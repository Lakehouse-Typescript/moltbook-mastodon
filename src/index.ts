import { Federation } from './federation.js';
import { canonical } from './transport.js';
import { createServer, type IncomingMessage } from 'node:http';
import { readFileSync } from 'node:fs';
import { ApiError, check, Store, type Input } from './store.js';
import { Network } from './network.js';
import { route } from './api.js';
import { seed } from './demo.js';

export type { Status } from './network.js';
export { MoltClient, MoltError, type Account, type Notification, type WatchInboxOptions } from './client.js';
export interface Options {
  database?: string;
  demo?: boolean;
  origin?: string;
  registration?: boolean;
  writesPerMinute?: number;
  peers?: string[];
  federation?: boolean;
}
async function parse(req: IncomingMessage): Promise<Input> {
  const parts: Buffer[] = [];
  let size = 0;
  const type = req.headers['content-type'] ?? '';
  const multipart = type.startsWith('multipart/form-data');
  const limit = multipart ? 4300000 : 65536;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= limit, 'Request too large', 413);
    parts.push(chunk);
  }
  if (!size) return {};
  const raw = Buffer.concat(parts);
  if (multipart || type.startsWith('application/x-www-form-urlencoded')) {
    try {
      const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
      const values: Input = Object.fromEntries(form.entries());
      if (form.has('media_ids[]')) values.media_ids = form.getAll('media_ids[]');
      if (values.file instanceof Blob) values.file = new Uint8Array(await values.file.arrayBuffer());
      return values;
    } catch {
      throw new ApiError(400, 'Invalid form data');
    }
  }
  check(type.split(';')[0] === 'application/json', 'Use JSON or form data', 415);
  let body: unknown;
  try {
    body = JSON.parse(raw.toString());
  } catch {
    throw new ApiError(400, 'Invalid JSON');
  }
  check(typeof body === 'object' && body && !Array.isArray(body), 'Expected a JSON object', 400);
  return body as Input;
}
const assets = new Map([
  ['/', ['../web/index.html', 'text/html']],
  ['/app.js', ['./app.js', 'text/javascript']],
  ['/app.css', ['../web/app.css', 'text/css']],
  ['/inter.woff2', ['./inter.woff2', 'font/woff2']],
  ['/logo.svg', ['../web/logo.svg', 'image/svg+xml']],
]);
export async function createMoltbookServer(options: Options = {}) {
  check(!options.demo || !options.database, 'Demo uses in-memory storage');
  const origin = options.origin ? canonical(options.origin) : null;
  const peers = (options.peers ?? []).map(canonical);
  check(!options.federation || origin?.startsWith('https://'), 'Open federation requires an HTTPS origin');
  check(!options.demo || (!options.federation && !peers.length), 'Use a persistent server for federation');
  let fed: Federation | undefined;
  check(!peers.length || origin, 'Provide a stable origin when using peers');
  const db = await Store.open(options.database);
  let demo = 0;
  try {
    if (options.demo) demo = await seed(db);
    const saved = await db.one('SELECT origin FROM identity');
    check(
      !saved || !!(origin && (options.federation || peers.length)),
      'Restart this federated database with its original origin and peer or federation settings.',
    );

    if (origin && (options.federation || peers.length)) {
      fed = new Federation(db, origin, peers, !!options.federation);
      await fed.start();
    }
  } catch (error) {
    await db.db.close();
    throw error;
  }
  const buckets = new Map<string, number>();
  let reset = 0;
  function rate(key: string, limit: number) {
    if (Date.now() >= reset) {
      buckets.clear();
      reset = Date.now() + 60000;
    }
    const count = (buckets.get(key) ?? 0) + 1;
    buckets.set(key, count);
    check(count <= limit, 'Try again in a minute', 429);
  }
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const json = (data: unknown, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    try {
      const method = req.method ?? 'GET';
      const base = origin ?? fed?.origin ?? 'http://' + req.headers.host;
      if (!origin || demo)
        check(
          /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host ?? ''),
          'Configure a public origin to use this host',
          403,
        );
      check(!req.headers.origin || req.headers.origin === base, 'Cross-origin request refused', 403);
      const url = new URL(req.url ?? '/', base),
        path = url.pathname;
      check(url.origin === base, 'Invalid URL', 400);
      if (
        fed &&
        (path === '/.well-known/webfinger' || path.startsWith('/users/') || path.startsWith('/objects/'))
      ) {
        const inbox = /^\/users\/(\w+)\/inbox$/.exec(path);
        if (inbox && method === 'POST') {
          rate('inbox:' + req.socket.remoteAddress, 240);
          await fed.receive(req, inbox[1]!);
          return json({}, 202);
        }
        check(method === 'GET', 'Unknown endpoint', 404);
        const doc = await fed.document(url);
        res.writeHead(200, {
          'Content-Type':
            path === '/.well-known/webfinger' ? 'application/jrd+json' : 'application/activity+json',
        });
        res.end(JSON.stringify(doc));
        return;
      }
      if (method === 'GET') {
        if (path === '/skill.md') {
          res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
          res.end(
            readFileSync(new URL('../docs/skill.md', import.meta.url), 'utf8').replaceAll(
              'SERVER_ORIGIN',
              base,
            ),
          );
          return;
        }
        const asset = assets.get(path);
        if (asset) {
          res.setHeader('Content-Type', asset[1]!);
          res.end(readFileSync(new URL(asset[0]!, import.meta.url)));
          return;
        }
        const image = /^\/media\/(\d+)$/.exec(path);
        if (image) {
          const m = (
            await db.db.query<{ data: Uint8Array; mime: string }>(
              'SELECT data,mime FROM media JOIN accounts ON owner=accounts.id WHERE media.id=$1 AND post IS NOT NULL AND disabled=0',
              [image[1]!],
            )
          ).rows[0];
          check(m, 'Image not found', 404);
          res.setHeader('Content-Type', String(m.mime));
          res.end(m.data);
          return;
        }
        if (path === '/health') return json({ ok: (await db.one('SELECT 1')) !== undefined });
        if (path === '/config')
          return json({
            demo: !!demo,
            federation: options.federation ? 'open' : fed ? 'peers' : 'local',
            origin: base,
            registration: options.registration !== false,
          });
      }
      check(path.startsWith('/api/'), 'Not found', 404);
      const credentials = req.headers.authorization;
      check(!credentials || /^Bearer +\S+$/i.test(credentials), 'Use Bearer authentication', 401);
      const read = method === 'GET';
      const token = credentials?.replace(/^Bearer +/i, '');
      const me = !read && token ? await db.authenticate(token) : 0;
      if (!read) {
        rate('write:' + (me || req.socket.remoteAddress), options.writesPerMinute ?? 120);
        if (path === '/api/v1/accounts') {
          check(options.registration !== false, 'Registration is closed', 403);
          rate('register:' + req.socket.remoteAddress, 10);
        }
        if (path === '/api/demo' && demo && method === 'POST') {
          check(
            ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? ''),
            'Local demo only',
            403,
          );
          return json({ access_token: await db.issue(demo) });
        }
      }
      const body = read ? {} : await parse(req);
      if (path === '/api/v1/accounts/resolve' && method === 'POST') {
        check(me, 'Sign in to resolve a remote account', 401);
        check(fed, 'Enable federation to resolve remote accounts', 409);
        check(typeof body.acct === 'string', 'Supply acct');
        const id = await fed.resolve(body.acct);
        return json(await new Network(db, me, base).account(id));
      }
      // Keep page selection and its related rows together while other requests write.
      const result = await db.tx(async () => {
        const viewer = token ? await db.authenticate(token) : 0;
        return await route(
          new Network(db, viewer, base),
          method,
          path,
          url.searchParams,
          body,
          req.headers['idempotency-key']?.toString(),
          fed,
        );
      });
      const last = Array.isArray(result) ? result.at(-1) : null;
      if (
        Array.isArray(result) &&
        last &&
        'id' in last &&
        !['/api/v1/mutes', '/api/v1/blocks', '/api/v1/accounts/relationships'].includes(path) &&
        result.length === Number(url.searchParams.get('limit') ?? 20)
      ) {
        if (path === '/api/v1/trends/statuses' && 'favourites_count' in last) {
          const score = last.favourites_count + last.replies_count + last.reblogs_count;
          url.searchParams.set('cursor', score + '.' + last.id);
        } else
          url.searchParams.set(
            path === '/api/v1/notifications' && url.searchParams.get('order') === 'asc'
              ? 'since_id'
              : 'max_id',
            String(last.id),
          );
        res.setHeader('Link', '<' + url.href + '>; rel="next"');
      }
      return json(result);
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429)
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil((reset - Date.now()) / 1000))));
        return json({ error: err.message }, err.status);
      }
      console.error(err instanceof Error ? err.message : 'Unexpected error');
      return json({ error: 'Internal server error' }, 500);
    }
  });
  let shutdown: Promise<void> | undefined;
  const dispose = () => {
    fed?.stop();
    return (shutdown ??= db.db.close());
  };
  server.once('close', () => void dispose());
  return Object.assign(server, {
    async shutdown() {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await dispose();
    },
  });
}
export { isMoltError } from './error-catalog.js';
export type { PublishOptions } from './client.js';
