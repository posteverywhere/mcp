/**
 * PostEverywhere API v1 Client
 *
 * Typed HTTP client wrapping the public REST API.
 * Used by the MCP server to call PostEverywhere endpoints.
 */

import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';

// THE version, read from package.json at runtime so it can't drift. The MCP
// server info and the API User-Agent both use it. Hardcoded copies drifted to
// 1.4.1 / 1.5.0 / 1.6.0 and then sat at 1.7.0 while the package was 1.9.0;
// the stale UA cost a real debugging detour on 2026-08-19.
// package.json is next to src/ and dist/ in the repo, the npm package and the
// hosted image (Dockerfile.http copies it to /srv), so '../package.json'
// resolves from both src/client.ts and dist/client.js.
export function readPackageVersion(): string {
  try {
    const v = createRequire(import.meta.url)('../package.json')?.version;
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch { /* fall through */ }
  return 'unknown';
}

export const MCP_VERSION = readPackageVersion();

/**
 * Maximum API response body the client will buffer: 10 MB. Anything larger
 * is rejected before JSON.parse, so a slow or oversized response cannot
 * hang the local MCP process or exhaust its memory.
 */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** Per-request timeout: 30 seconds. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Validate the API base URL before any Bearer key is sent to it.
 * The key must only travel over https, and never with embedded credentials.
 * http is allowed only for loopback hosts (local development against a
 * dummy server); every other host must be https.
 */
export function validateBaseUrl(raw: string): string {
  const baseUrl = raw.replace(/\/$/, '');
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid POSTEVERYWHERE_BASE_URL: "${raw}" is not a valid URL.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid POSTEVERYWHERE_BASE_URL: credentials must not be embedded in the base URL.');
  }
  const isLoopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`Invalid POSTEVERYWHERE_BASE_URL: "${parsed.protocol}//${parsed.hostname}" — the API base URL must use https (http is only allowed for loopback hosts). The Bearer API key is never sent over cleartext http to a remote host.`);
  }
  return baseUrl;
}

/**
 * The MCP tool being run, so each API call can say which tool made it
 * (X-PE-MCP-Tool). The customer sees this in Developers > Logs ("create_post"
 * instead of "POST /v1/posts"). A label only: it grants nothing.
 */
export const currentTool = new AsyncLocalStorage<string>();

/**
 * The workspace a tool call names (all-workspace connections, Nov 3 2026). Sent
 * as X-PE-Workspace. The API answers an all-workspace key with
 * X-PE-Workspace-Used / X-PE-Workspace-Name, recorded here so the tool result
 * can say which workspace it acted in.
 */
export interface WorkspaceCall {
  requested?: string;
  usedId?: string | null;
  usedName?: string | null;
}
export const currentWorkspace = new AsyncLocalStorage<WorkspaceCall>();

export interface ApiResponse<T = unknown> {
  data: T;
  error: { message: string; code?: string; retryable?: boolean; details?: unknown } | null;
  meta: { request_id: string; timestamp: string };
}

/**
 * Build the tool error text from a v1 error envelope. The API returns a code,
 * a retryable flag and details (e.g. per-platform validation errors and a
 * hint); passing only `message` left agents blind ("Platform validation
 * failed") so they retried the same request until they hit the rate limit.
 */
export function describeApiError(
  error: NonNullable<ApiResponse['error']>,
  status: number,
  retryAfter: string | null,
): string {
  // 402 = plan or credits. State the fact only: no upgrade links or sales
  // wording in tool output (app directory commerce rules), and nothing to retry.
  if (status === 402) {
    return "This action is not available with the account's current plan or remaining AI credits (HTTP 402). Do not retry. Tell the user it is not available on their current plan.";
  }
  const parts: string[] = [error.message];
  if (error.code) parts.push(`(code: ${error.code}, HTTP ${status})`);
  if (error.details !== undefined && error.details !== null) {
    let detail = typeof error.details === 'string' ? error.details : JSON.stringify(error.details);
    if (detail.length > 1500) detail = detail.slice(0, 1500) + '...';
    parts.push(`Details: ${detail}`);
  }
  if (status === 429) {
    const wait = retryAfter && /^\d+$/.test(retryAfter) ? `${retryAfter} seconds` : 'a while';
    parts.push(`Rate limited: wait ${wait} before trying again, and do not retry in a loop.`);
  } else if (error.retryable === false) {
    parts.push('Retrying the same request will fail the same way: fix the request first, or tell the user what needs to change.');
  } else if (error.retryable === true) {
    parts.push('This may be temporary: you can retry once.');
  }
  return parts.join(' ');
}

export interface Account {
  id: number;
  platform: string;
  account_name: string;
  avatar_url: string | null;
  is_active: boolean;
  created_at: string;
  health: { status: string; can_post: boolean };
}

export interface PostDestination {
  id: string;
  platform: string;
  status: string;
  account_name: string | null;
  account_id: number | null;
  published_at: string | null;
  platform_post_id: string | null;
  error: unknown | null;
  attempts: number;
}

export interface Post {
  id: string;
  content: string;
  media: unknown[];
  scheduled_for: string;
  timezone: string;
  status: string;
  destinations: PostDestination[];
  created_at: string;
  updated_at: string;
}

export interface BestTimeSlot {
  day_of_week: number;
  iso_weekday: number;
  hour: number;
  time: string;
  label: string;
  basis: 'personal' | 'platform' | 'general';
  score: number | null;
  next: { date: string; time: string; iso: string };
}

export interface BestTimesResult {
  account_id: number | null;
  account_name: string | null;
  platform: string;
  basis: 'personal' | 'platform' | 'general';
  confidence: 'high' | 'medium' | 'low' | null;
  sample_size: number;
  timezone: string;
  slots: BestTimeSlot[];
  note: string;
}

export interface BestTimesResponse {
  timezone: string;
  best_times: BestTimesResult[];
  combined: BestTimesResult | null;
  next_best: BestTimeSlot | null;
}

export interface PostResult {
  id: string;
  platform: string;
  status: string;
  account_name: string | null;
  account_id: number | null;
  published_at: string | null;
  platform_post_id: string | null;
  platform_post_url: string | null;
  error: unknown | null;
  attempts: number;
  next_retry_at: string | null;
}

export interface MediaItem {
  id: string;
  type: string;
  mime_type: string;
  file_size: number;
  status: string;
  original_name: string | null;
  url: string | null;
  thumbnail_url: string | null;
  dimensions: { width: number; height: number } | null;
  aspect_ratio: number | null;
  orientation: string | null;
  created_at: string;
}

export class PostEverywhereClient {
  private baseUrl: string;
  private apiKey: string;
  private surface?: string;

  constructor(opts: { baseUrl?: string; apiKey: string; surface?: string }) {
    this.baseUrl = validateBaseUrl(opts.baseUrl ?? 'https://app.posteverywhere.ai');
    this.apiKey = opts.apiKey;
    this.surface = opts.surface;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}/api/v1${path}`;
    const resp = await fetch(url, {
      method,
      // 30s deadline: without this a stalled API response hangs the MCP
      // process indefinitely (no timeout existed before this fix).
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        // Identifies MCP traffic to the v1 logger (→ PostHog client_tool='mcp').
        // Not a secret; lets us track MCP usage without touching this
        // zero-secret container's security model. Keep in step with package version.
        'User-Agent': `posteverywhere-mcp/${MCP_VERSION}`,
        ...(currentTool.getStore() ? { 'X-PE-MCP-Tool': currentTool.getStore() as string } : {}),
        ...(this.surface ? { 'X-PE-MCP-Surface': this.surface } : {}),
        ...(currentWorkspace.getStore()?.requested ? { 'X-PE-Workspace': currentWorkspace.getStore()!.requested as string } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const wsCall = currentWorkspace.getStore();
    const usedId = resp.headers?.get?.('x-pe-workspace-used');
    if (wsCall && usedId) {
      wsCall.usedId = usedId;
      const rawName = resp.headers.get('x-pe-workspace-name');
      try { wsCall.usedName = rawName ? decodeURIComponent(rawName) : null; } catch { wsCall.usedName = rawName; }
    }

    // Stream the body with a hard size cap instead of resp.text(): an
    // unbounded read lets one oversized response buffer without limit.
    let text = '';
    if (!resp.body) {
      text = await resp.text();
      if (text.length > MAX_RESPONSE_BYTES) {
        throw new Error(
          `PostEverywhere API returned a response larger than ${MAX_RESPONSE_BYTES} bytes. ` +
          'This is a temporary server problem: wait about 30 seconds, then try once more with a narrower request (e.g. a smaller limit).'
        );
      }
    } else {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          if (text.length > MAX_RESPONSE_BYTES) {
            await reader.cancel();
            throw new Error(
              `PostEverywhere API returned a response larger than ${MAX_RESPONSE_BYTES} bytes. ` +
              'This is a temporary server problem: wait about 30 seconds, then try once more with a narrower request (e.g. a smaller limit).'
            );
          }
        }
        text += decoder.decode();
      } finally {
        reader.releaseLock();
      }
    }
    let json: ApiResponse<T>;
    try {
      json = JSON.parse(text) as ApiResponse<T>;
    } catch {
      // A proxy or gateway page (502/504, timeout) is not JSON. Say so plainly
      // instead of surfacing "Unexpected token <" to the agent.
      throw new Error(
        `PostEverywhere API returned HTTP ${resp.status} with a non-JSON body. ` +
        'This is a temporary server problem: wait about 30 seconds, then try once more.'
      );
    }

    if (json.error) {
      throw new Error(describeApiError(json.error, resp.status, resp.headers.get('retry-after')));
    }

    return json.data;
  }

  // ─── Accounts ──────────────────────────────────────────────

  /** next_step: present only while the workspace has no posts (a first-post suggestion). */
  async listAccounts(): Promise<{ accounts: Account[]; next_step?: string }> {
    return this.request('GET', '/accounts');
  }

  async getAccount(id: number): Promise<Account> {
    return this.request('GET', `/accounts/${id}`);
  }

  // ─── Posts ─────────────────────────────────────────────────

  async listPosts(params?: { status?: string; platform?: string; limit?: number; offset?: number; approval?: string }): Promise<{ posts: Post[]; pagination: { limit: number; offset: number } }> {
    const qs = new URLSearchParams();
    if (params?.approval) qs.set('approval', params.approval);
    if (params?.status) qs.set('status', params.status);
    if (params?.platform) qs.set('platform', params.platform);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return this.request('GET', `/posts${query ? '?' + query : ''}`);
  }

  async getPost(id: string): Promise<Post> {
    return this.request('GET', `/posts/${id}`);
  }

  async createPost(body: {
    content: string;
    account_ids?: number[];
    scheduled_for?: string;
    timezone?: string;
    media_ids?: string[];
    platform_content?: Record<string, unknown>;
    draft?: boolean;
    /**
     * Let the workspace queue pick the time. Mutually exclusive with
     * scheduled_for - the API refuses both with conflicting_schedule_mode.
     */
    use_queue?: boolean;
    /** The parts after content, in order. Posted as a linked thread (X, Threads, Bluesky). */
    thread_posts?: string[];
    /** Video cover / YouTube thumbnail: an image URL or a media_id from upload_media_from_url. */
    cover_photo?: { url?: string; media_id?: string };
    /** Group the post into a campaign (id from create_campaign / list_campaigns). */
    campaign_id?: number;
    /** With draft: true, send the draft for approval in the workspace's approval workflow. */
    request_approval?: boolean;
  }): Promise<{ post_id: string; status: string; scheduled_for: string | null; accounts_count?: number; message: string; next_steps?: Record<string, string> }> {
    return this.request('POST', '/posts', body);
  }

  /** Publish or schedule a draft (created with createPost({ draft: true })). */
  async schedulePost(id: string, body: {
    scheduled_for?: string;
    publish_now?: boolean;
    account_ids?: number[];
    timezone?: string;
  }): Promise<{ post_id: string; status: string; scheduled_for: string; publish_now: boolean; destinations: Array<{ account_id: number; platform: string; status: string }>; message: string }> {
    return this.request('POST', `/posts/${id}/schedule`, body);
  }

  async updatePost(id: string, body: {
    content?: string;
    scheduled_for?: string;
    timezone?: string;
    account_ids?: number[];
    media_ids?: string[];
    platform_content?: Record<string, unknown>;
    thread_posts?: string[];
  }): Promise<Post> {
    return this.request('PATCH', `/posts/${id}`, body);
  }

  async deletePost(id: string, opts: { deleteOnX?: boolean; platforms?: string[] } = {}): Promise<{ deleted: boolean; id: string; x_deletion?: Array<{ xPostId: string; deleted: boolean; error?: string }>; [key: string]: unknown }> {
    // Platforms whose live copies are deleted too (?delete_on_platforms=x,facebook,...). None = PostEverywhere only.
    const platforms = [...new Set([...(opts.deleteOnX ? ['x'] : []), ...(opts.platforms ?? [])])];
    return this.request('DELETE', `/posts/${id}${platforms.length ? `?delete_on_platforms=${platforms.join(',')}` : ''}`);
  }

  // ─── Post Results ──────────────────────────────────────────

  async getPostResults(id: string): Promise<{ post_id: string; post_status: string; results: PostResult[] }> {
    return this.request('GET', `/posts/${id}/results`);
  }

  // ─── Retry ─────────────────────────────────────────────────

  async retryPost(id: string): Promise<{ retried_count: number; destinations: Array<{ id: string; platform: string; new_status: string }> }> {
    return this.request('POST', `/posts/${id}/retry`);
  }

  // ─── Media ─────────────────────────────────────────────────

  /** The workspace's Brand Kit (null when none is set up). */
  async getBrand(): Promise<{
    brand: Record<string, unknown> | null;
    brands: Array<{ id: string; name: string; is_default: boolean }>;
    message: string;
  }> {
    return this.request('GET', '/brand');
  }

  /**
   * Preview the workspace posting queue: its slots and the next openings.
   * The upcoming list is a FORECAST, not a reservation - a slot is only
   * allocated when a post is created with use_queue.
   */
  async getQueue(params?: { preview?: number }): Promise<{
    queue: { id: string; name: string; timezone: string; slots: Array<{ day_of_week: number; time: string }> } | null;
    upcoming: Array<{ date: string; time: string }>;
    exhausted?: boolean;
    message?: string;
  }> {
    const qs = params?.preview ? `?preview=${params.preview}` : '';
    return this.request('GET', `/queue${qs}`);
  }

  /**
   * Best times to post for accounts (combined when several) or a platform.
   * Read-only. `next_best` is the soonest of the top three slots.
   */
  async getBestTimes(params: { account_ids?: number[]; platform?: string; timezone?: string; count?: number }): Promise<BestTimesResponse> {
    const qs = new URLSearchParams();
    if (params.account_ids?.length) qs.set('account_ids', params.account_ids.join(','));
    if (params.platform) qs.set('platform', params.platform);
    if (params.timezone) qs.set('timezone', params.timezone);
    if (params.count) qs.set('count', String(params.count));
    return this.request('GET', `/best-times?${qs.toString()}`);
  }

  async listMedia(params?: { type?: string; limit?: number; offset?: number }): Promise<{ media: MediaItem[]; pagination: { limit: number; offset: number } }> {
    const qs = new URLSearchParams();
    if (params?.type) qs.set('type', params.type);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const query = qs.toString();
    return this.request('GET', `/media${query ? '?' + query : ''}`);
  }

  async uploadMedia(body: {
    filename: string;
    content_type: string;
    size: number;
    platforms?: string[];
    width?: number;
    height?: number;
    duration?: number;
  }): Promise<{ media_id: string; upload_url: string; provider: string; protocol: string; expires_in: number; max_size: number }> {
    return this.request('POST', '/media/upload', body);
  }

  /** Confirm a direct upload finished (after PUTting the bytes to upload_url). */
  async completeMediaUpload(id: string): Promise<any> {
    return this.request('POST', `/media/${encodeURIComponent(id)}/complete`, {});
  }

  /** Approval workflow: clear a pending post (it still needs schedule_post to go out). */
  async approvePost(id: string, note?: string): Promise<any> {
    return this.request('POST', `/posts/${encodeURIComponent(id)}/approve`, note ? { note } : {});
  }

  /** Approval workflow: send a post back to its author with a note. */
  async requestPostChanges(id: string, note: string): Promise<any> {
    return this.request('POST', `/posts/${encodeURIComponent(id)}/request-changes`, { note });
  }

  async uploadMediaFromUrl(body: {
    url: string;
    filename?: string;
  }): Promise<{
    media_id: string;
    media_ids: string[];
    media_status: 'ready';
    type: 'image';
    url: string;
    filename: string;
    size: number;
    content_type: string;
    source_url: string;
    next_step: string;
  }> {
    return this.request('POST', '/media/upload-from-url', body);
  }

  async getMediaStatus(id: string): Promise<{
    id: string;
    type: string;
    mime_type: string;
    file_size: number;
    status: string;
    dimensions: { width: number; height: number } | null;
    aspect_ratio: number | null;
    orientation: string | null;
    created_at: string;
  }> {
    return this.request('GET', `/media/${id}`);
  }

  /**
   * force: true deletes a file that scheduled posts still use (the API then cancels those
   * posts, marking them failed). Without it the API answers 409 media_in_use.
   */
  async deleteMedia(id: string, opts?: { force?: boolean }): Promise<{ deleted: boolean; id: string; cancelled_post_count?: number }> {
    return this.request('DELETE', `/media/${id}${opts?.force ? '?force=true' : ''}`);
  }

  // ─── AI ───────────────────────────────────────────────────

  async generateImage(body: {
    prompt: string;
    aspect_ratio?: string;
    model?: string;
    add_logo?: boolean;
  }): Promise<{ media_id: string; model: string; aspect_ratio: string; credits_used: number; credits_remaining: number; message: string; logo_added?: boolean }> {
    return this.request('POST', '/ai/generate-image', body);
  }

  async generateCaption(body: {
    topic: string;
    platform?: string;
    tone?: string;
    length?: string;
    include_hashtags?: boolean;
    include_emojis?: boolean;
    count?: number;
  }): Promise<{ captions: string[]; platform: string | null; tone: string; length: string; count_requested: number; count_returned: number; credits_used: number; credits_remaining: number }> {
    return this.request('POST', '/ai/generate-caption', body);
  }

  // ─── Introspection ─────────────────────────────────────────

  /** GET /v1/me/workspaces: the workspaces this connection can use (Nov 3 2026). */
  async listWorkspaces(): Promise<unknown> {
    return this.request('GET', '/me/workspaces');
  }

  async getMe(): Promise<{
    api_key: { id: string; key_prefix: string; name: string; scopes: string[]; last_used_at: string; created_at: string; expires_at: string | null } | null;
    scopes: string[];
    user: { id: number; email: string; name: string };
    organization: { id: string; name: string; subscription_plan: string; subscription_status: string; entitled: boolean };
    workspace: { id: string; name: string };
    quota: {
      accounts: { used: number; limit: number };
      ai_credits: { used: number; limit: number; bonus: number };
      storage_bytes: { used: number; limit: number };
      team_seats: { limit: number };
    };
    stats: { posts_last_30d: number; total_posts: number };
    /** Present only while the workspace has no posts: a first post to suggest. */
    next_step?: string;
  }> {
    return this.request('GET', '/me');
  }

  // ─── Platform rules ────────────────────────────────────────

  /**
   * The server's canonical per-platform limits. Exists so agents never hardcode
   * character caps or media constraints — a platform added server-side lights up
   * here with no client change (the "thin-client law", see the route's header).
   *
   * Worth calling BEFORE composing: the alternative is posting and learning the
   * rules from a 400. Measured 2026-08-17, one week of v1 errors: 1,056 × 400
   * where the top classes are content/format violations this endpoint predicts.
   */
  async getPlatformRules(): Promise<{
    platforms: Record<string, {
      characterLimit: number;
      media: { video: unknown | null; image: unknown | null };
      features: string[];
    }>;
  }> {
    return this.request('GET', '/platform-rules');
  }

  // ─── Analytics ─────────────────────────────────────────────

  async getAnalyticsSummary(params?: { period?: 'today' | 'week' | 'month' | 'all' | 'custom'; from?: string; to?: string }): Promise<any> {
    const q = new URLSearchParams();
    if (params?.period) q.set('period', params.period);
    if (params?.from)   q.set('from', params.from);
    if (params?.to)     q.set('to', params.to);
    const qs = q.toString();
    return this.request('GET', `/analytics/summary${qs ? `?${qs}` : ''}`);
  }

  // ─── Campaigns ─────────────────────────────────────────────

  async listCampaigns(params?: { status?: 'active' | 'archived'; limit?: number; offset?: number }): Promise<any> {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.limit !== undefined)  q.set('limit', String(params.limit));
    if (params?.offset !== undefined) q.set('offset', String(params.offset));
    const qs = q.toString();
    return this.request('GET', `/campaigns${qs ? `?${qs}` : ''}`);
  }
  async createCampaign(body: { name: string; description?: string; color?: string; status?: 'active' | 'archived' }): Promise<any> {
    return this.request('POST', '/campaigns', body);
  }
  async getCampaign(id: number): Promise<any> {
    return this.request('GET', `/campaigns/${id}`);
  }
  async updateCampaign(id: number, body: { name?: string; description?: string; color?: string; status?: 'active' | 'archived' }): Promise<any> {
    return this.request('PATCH', `/campaigns/${id}`, body);
  }
  async deleteCampaign(id: number): Promise<any> {
    return this.request('DELETE', `/campaigns/${id}`);
  }

  // ─── Bulk Posts ────────────────────────────────────────────

  async bulkCreatePosts(posts: any[]): Promise<{ summary: { total: number; succeeded: number; failed: number }; results: any[] }> {
    return this.request('POST', '/posts/bulk', { posts });
  }
  async retryFailedPosts(filter: {
    post_ids?: string[];
    account_id?: number;
    platform?: string;
    failed_after?: string;
    failed_before?: string;
    max_attempts?: number;
  }): Promise<{ retried_count: number; destinations: any[]; message: string }> {
    return this.request('POST', '/posts/retry-failed', filter);
  }

  // ─── Account Health ────────────────────────────────────────

  async getAccountHealth(id: number): Promise<any> {
    return this.request('GET', `/accounts/${id}/health`);
  }

  // ─── Account Insights ──────────────────────────────────────

  async getAccountInsights(id: number, params?: { days?: 7 | 30 | 90; refresh?: boolean }): Promise<any> {
    const qs = new URLSearchParams();
    if (params?.days) qs.set('days', String(params.days));
    if (params?.refresh) qs.set('refresh', 'true');
    const q = qs.toString();
    return this.request('GET', `/accounts/${id}/insights${q ? `?${q}` : ''}`);
  }

  // ─── Account Connect (agent-driven) ────────────────────────

  async createConnectLink(platform: string): Promise<any> {
    return this.request('POST', '/accounts/connect-link', { platform });
  }

  async createReconnectLink(accountId: number): Promise<any> {
    return this.request('POST', `/accounts/${accountId}/reconnect`);
  }

  async connectCredentialAccount(body: {
    platform: string;
    bot_token?: string;
    channel?: string;
    webhook_url?: string;
    handle?: string;
    app_password?: string;
    site_url?: string;
    username?: string;
  }): Promise<any> {
    return this.request('POST', '/accounts/connect-credential', body);
  }

  // ─── Webhooks ──────────────────────────────────────────────

  async listWebhooks(): Promise<{ webhooks: any[] }> {
    return this.request('GET', '/webhooks');
  }
  async createWebhook(body: { url: string; events: string[]; name?: string; description?: string }): Promise<{ id: string; url: string; events: string[]; secret: string; secret_warning: string }> {
    return this.request('POST', '/webhooks', body);
  }
  async getWebhook(id: string): Promise<any> {
    return this.request('GET', `/webhooks/${id}`);
  }
  async updateWebhook(id: string, body: { url?: string; events?: string[]; name?: string; description?: string; is_active?: boolean }): Promise<any> {
    return this.request('PATCH', `/webhooks/${id}`, body);
  }
  async deleteWebhook(id: string): Promise<{ id: string; deleted: boolean }> {
    return this.request('DELETE', `/webhooks/${id}`);
  }
  async testWebhook(id: string): Promise<{ ok: boolean; status: number; duration_ms: number; error: string | null; message: string }> {
    return this.request('POST', `/webhooks/${id}/test`);
  }

  // ─── Enhanced listPosts (overload with new filters) ────────

  async listPostsAdvanced(params?: {
    status?: string;            // comma-separated
    platform?: string;          // comma-separated
    account_id?: number;
    campaign_id?: number;
    created_after?: string;
    created_before?: string;
    scheduled_after?: string;
    scheduled_before?: string;
    published_after?: string;
    published_before?: string;
    updated_after?: string;
    search?: string;
    sort?: 'created_at' | 'scheduled_for' | 'published_at' | 'updated_at';
    order?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  }): Promise<{ posts: Post[]; pagination: { limit: number; offset: number; total: number; has_more: boolean } }> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null) q.set(k, String(v));
    }
    const qs = q.toString();
    return this.request('GET', `/posts${qs ? `?${qs}` : ''}`);
  }
}
