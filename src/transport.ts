import { request as http, type IncomingMessage } from 'node:http';
import { request as https } from 'node:https';
import { lookup } from 'node:dns/promises';
import { createHash, sign, verify } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { check, ApiError, type Input } from './store.js';

export function address(v: unknown) {
  check(typeof v === 'string' && v.length <= 2048 && URL.canParse(v), 'Expected an absolute URL');
  const url = new URL(v);
  check(!url.username && !url.password && ['https:', 'http:'].includes(url.protocol), 'Invalid peer URL');
  return url;
}
export function canonical(v: string) {
  const url = address(v);
  check(url.href === url.origin + '/', 'Use an origin without a path');
  check(
    url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    'Use HTTPS for network peers',
  );
  return url.origin;
}
const digest = (raw: Buffer | string) => 'SHA-256=' + createHash('sha256').update(raw).digest('base64');
export function signature(req: IncomingMessage, raw: Buffer, keyId: string, pem: string) {
  const fields = Object.fromEntries(
    Array.from(String(req.headers.signature ?? '').matchAll(/([\w-]+)="([^"]*)"/g), (m) => [m[1], m[2]]),
  );
  check(fields.keyId === keyId && fields.signature && fields.headers, 'Expected an HTTP signature', 401);
  const names = String(fields.headers).split(' ');
  check(
    ['(request-target)', 'host', 'date', 'digest'].every((h) => names.includes(h)),
    'Missing signed header',
    401,
  );
  check(Math.abs(Date.now() - Date.parse(req.headers.date ?? '')) < 300000, 'Stale request', 401);
  check(
    String(req.headers.digest).replace(/^sha-256=/i, 'SHA-256=') === digest(raw),
    'Invalid body digest',
    401,
  );
  const text = names
    .map((h) => h + ': ' + (h === '(request-target)' ? 'post ' + req.url : req.headers[h]))
    .join('\n');
  let valid = false;
  try {
    valid = verify('RSA-SHA256', Buffer.from(text), pem, Buffer.from(fields.signature, 'base64'));
  } catch {}
  check(valid, 'Invalid HTTP signature', 401);
}
export function signingHeaders(url: URL, raw: string, actor: string, privateKey: string) {
  const date = new Date().toUTCString(),
    hash = digest(raw);
  const text = [
    '(request-target): post ' + url.pathname + url.search,
    'host: ' + url.host,
    'date: ' + date,
    'digest: ' + hash,
  ].join('\n');
  const sig = sign('RSA-SHA256', Buffer.from(text), privateKey).toString('base64');
  return {
    host: url.host,
    date,
    digest: hash,
    'content-type': 'application/activity+json',
    signature: `keyId="${actor}#main-key",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${sig}"`,
  };
}
export async function readObject(r: IncomingMessage, limit = 512 * 1024) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of r) {
    size += c.length;
    check(size <= limit, 'Document too large', 413);
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks);
  let value: unknown;
  try {
    value = JSON.parse(raw.toString());
  } catch {
    throw new ApiError(400, 'Invalid JSON document');
  }
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected an object', 400);
  return { raw, value: value as Input };
}
export class Transport {
  readonly peers: Set<string>;
  constructor(
    peers: string[],
    readonly open: boolean,
  ) {
    this.peers = new Set(peers.map(canonical));
  }
  allow(url: URL) {
    check(
      !url.hash && (this.peers.has(url.origin) || (this.open && url.protocol === 'https:' && !url.port)),
      'Server outside federation policy',
      403,
    );
  }
  async request(url: URL, raw?: string, headers: Record<string, string> = {}): Promise<Input> {
    this.allow(url);
    try {
      const name = url.hostname.replace(/^\[|\]$/g, '');
      const dest = await lookup(name, { family: name === 'localhost' ? 4 : 0 });
      if (!this.peers.has(url.origin))
        check(ipaddr.process(dest.address).range() === 'unicast', 'Use a public server address', 403);
      // Pin the address checked above while retaining the URL host for TLS and HTTP.
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = (url.protocol === 'https:' ? https : http)(
          url,
          {
            method: raw ? 'POST' : 'GET',
            headers: {
              Accept:
                url.pathname === '/.well-known/webfinger'
                  ? 'application/jrd+json'
                  : 'application/activity+json',
              ...headers,
            },
            agent: false,
            family: dest.family,
            lookup: (_host, _opts, cb) => cb(null, dest.address, dest.family),
            signal: AbortSignal.timeout(8000),
          },
          resolve,
        );
        req.on('error', reject);
        req.end(raw);
      });
      const code = response.statusCode ?? 500;
      if (code < 200 || code >= 300) {
        response.destroy();
        throw new ApiError(502, 'Peer returned HTTP ' + code);
      }
      if (raw) {
        response.destroy();
        return {};
      }
      return (await readObject(response)).value;
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError(502, 'Could not reach peer');
    }
  }
}
