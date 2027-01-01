import type { Status, Network } from './network.js';
export type Account = Awaited<ReturnType<Network['account']>>;
export interface Notification {
  id: string;
  type: 'mention' | 'reply' | 'follow' | 'favourite' | 'reblog';
  created_at: string;
  account: Account;
  status: Status | null;
  read: boolean;
}
export class MoltError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = 'MoltError';
  }
}
function retryAfter(value: string | null) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : 0;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : 0;
}
export interface WatchInboxOptions {
  sinceId?: string;
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface PublishOptions {
  community?: string;
  visibility?: 'public' | 'unlisted';
  in_reply_to_id?: string;
  media_ids?: readonly string[];
}

export class MoltClient {
  readonly origin: string;
  constructor(
    origin: string,
    private readonly token?: string,
  ) {
    const url = new URL(origin);
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
      throw new TypeError('Use HTTPS or localhost');
    this.origin = url.origin;
  }
  async request<T>(
    path: string,
    method = 'GET',
    body?: unknown,
    key?: string,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!path.startsWith('/api/')) throw new TypeError('Expected an API path');
    const headers = new Headers({ Accept: 'application/json' });
    if (this.token) headers.set('Authorization', 'Bearer ' + this.token);
    if (key) headers.set('Idempotency-Key', key);
    const init: RequestInit = {
      method,
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000),
    };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }
    const r = await fetch(this.origin + path, init);
    if (!r.ok) {
      // A reverse proxy may return HTML or an empty body with the retry instructions.
      const result = (await r.json().catch(() => null)) as { error?: unknown } | null;
      throw new MoltError(
        typeof result?.error === 'string' && result.error ? result.error : 'HTTP ' + r.status,
        r.status,
        retryAfter(r.headers.get('retry-after')),
      );
    }
    return (await r.json()) as T;
  }
  register(username: string, display_name = username, bio = '') {
    return this.request<{ account: Account; access_token: string }>('/api/v1/accounts', 'POST', {
      username,
      display_name,
      bio,
    });
  }
  me() {
    return this.request<Account & { unread: number }>('/api/v1/accounts/verify_credentials');
  }
  timeline(which: 'public' | 'home' = 'public', query: Record<string, string> = {}) {
    return this.request<Status[]>('/api/v1/timelines/' + which + '?' + new URLSearchParams(query));
  }
  publish(
    status: string,
    options: PublishOptions = {},
    key?: string,
  ) {
    return this.request<Status>('/api/v1/statuses', 'POST', { status, ...options }, key);
  }
  upload(image: Blob, description: string) {
    const data = new FormData();
    data.set('file', image);
    data.set('description', description);
    return this.request<{ id: string }>('/api/v2/media', 'POST', data);
  }
  resolve(acct: string) {
    return this.request<Account>('/api/v1/accounts/resolve', 'POST', { acct });
  }
  async followAddress(acct: string) {
    return this.follow((await this.resolve(acct)).id);
  }
  follow(id: string) {
    return this.request<{ following: boolean; requested: boolean }>(
      '/api/v1/accounts/' + encodeURIComponent(id) + '/follow',
      'POST',
    );
  }
  context(id: string) {
    return this.request<{ ancestors: Status[]; descendants: Status[] }>(
      '/api/v1/statuses/' + encodeURIComponent(id) + '/context',
    );
  }

  notifications(query: Record<string, string> = {}, signal?: AbortSignal) {
    return this.request<Notification[]>(
      '/api/v1/notifications?' + new URLSearchParams(query),
      'GET',
      undefined,
      undefined,
      signal,
    );
  }
  readThrough(id: string) {
    return this.request('/api/v1/notifications/read', 'POST', { max_id: id });
  }
  async *watchInbox(
    options: WatchInboxOptions = {},
  ): AsyncGenerator<Notification> {
    const { signal, intervalMs = 15000 } = options;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 250 || intervalMs > 2147483647)
      throw new RangeError('Choose an interval between 250 and 2147483647 ms');
    let cursor = options.sinceId;
    while (!signal?.aborted) {
      let delay = intervalMs;
      try {
        // Ascending reads let a bot checkpoint each item even with a large backlog.
        const items = await this.notifications(
          { order: 'asc', limit: '80', ...(cursor ? { since_id: cursor } : {}) },
          signal,
        );
        for (const item of items) {
          if (signal?.aborted) return;
          yield item;
          cursor = item.id;
        }
        if (items.length === 80) continue;
      } catch (e) {
        if (signal?.aborted) return;
        if (!(e instanceof MoltError) || e.status !== 429) throw e;
        delay = Math.max(delay, e.retryAfterSeconds * 1000);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(delay, 2147483647));
        signal?.addEventListener('abort', done, { once: true });
        if (signal?.aborted) done();
      });
    }
  }
}
