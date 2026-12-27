import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { type Store, type Input, check, iso, field, handle, ApiError } from './store.js';
import { Network, html, type Status, integer } from './network.js';
import { Transport, address, readObject, signature, signingHeaders } from './transport.js';

const context = 'https://www.w3.org/ns/activitystreams';
const everyone = context + '#Public';
function object(v: unknown): Input {
  check(v && typeof v === 'object' && !Array.isArray(v), 'Invalid activity object');
  return v as Input;
}
function plain(v: unknown, max: number) {
  const text = field(v, max * 10, 'Content')
    .replace(/<br\s*\/?>|<\/p>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
    .trim();
  return Array.from(text).slice(0, max).join('');
}
const list = (v: unknown) => (Array.isArray(v) ? v : [v]);
export class Federation {
  readonly transport: Transport;
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  constructor(
    readonly db: Store,
    readonly origin: string,
    peers: string[],
    open: boolean,
  ) {
    this.transport = new Transport(peers, open);
  }
  async start() {
    const { db, origin } = this;
    const old = await db.one('SELECT origin FROM identity');
    check(
      !old || old.origin === origin,
      'This database belongs to ' + old?.origin + '. Keep the original server URL.',
    );
    await db.run('INSERT INTO identity VALUES($1) ON CONFLICT DO NOTHING', origin);
    this.timer = setInterval(
      () =>
        void this.flush().catch((error) => {
          if (!this.stopped) console.error('Delivery queue:', error.message);
        }),
      500,
    );
    this.timer.unref();
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }
  private async local(id: number) {
    const a = await this.db.one(
      'SELECT username FROM accounts WHERE id=$1 AND disabled=0 AND id NOT IN (SELECT account FROM remote)',
      id,
    );
    check(a, 'Local account not found', 404);
    return this.origin + '/users/' + a.username;
  }
  private async keys(owner: number) {
    let key = await this.db.one('SELECT * FROM keys WHERE owner=$1', owner);
    if (!key) {
      const pair = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      await this.db.run(
        'INSERT INTO keys VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        owner,
        pair.privateKey,
        pair.publicKey,
      );
      key = (await this.db.one('SELECT * FROM keys WHERE owner=$1', owner))!;
    }
    return { secret: String(key.secret), pem: String(key.pem) };
  }
  private async find(name: string) {
    const a = await this.db.one('SELECT id FROM accounts WHERE username=$1 AND disabled=0', handle(name));
    check(a, 'Account not found', 404);
    return Number(a.id);
  }
  private async remote(id: number) {
    return await this.db.one('SELECT * FROM remote WHERE account=$1', id);
  }
  private async uri(id: number) {
    return String(
      (await this.db.one('SELECT uri FROM objects WHERE post=$1', id))?.uri ?? this.origin + '/objects/' + id,
    );
  }
  private async note(s: Status) {
    const actor = await this.local(+s.account.id);
    const parent = s.in_reply_to_id
      ? await this.db.one('SELECT author FROM posts WHERE id=$1', s.in_reply_to_id)
      : null;
    const target = parent ? (await this.remote(Number(parent.author)))?.uri : null;
    const mentions = new Map<string, string>();
    if (target) mentions.set(String(target), '');
    for (const match of s.text.matchAll(/(?:^|\s)@([a-zA-Z][a-zA-Z0-9_]{1,29}@[a-zA-Z0-9.:-]+)/g)) {
      const name = match[1]!.toLowerCase().replace(/[.:]+$/, '');
      const remote = await this.db.one(
        'SELECT uri FROM remote JOIN accounts ON account=id WHERE username=$1 AND disabled=0',
        name,
      );
      if (remote) mentions.set(String(remote.uri), '@' + name);
    }
    return {
      id: await this.uri(+s.id),
      type: 'Note',
      attributedTo: actor,
      content: s.content,
      published: s.created_at,
      updated: s.edited_at,
      inReplyTo: s.in_reply_to_id ? await this.uri(+s.in_reply_to_id) : null,
      to: [everyone],
      cc: [actor + '/followers', ...mentions.keys()],
      url: s.url,
      attachment: s.media_attachments.map((m) => ({ type: 'Image', url: m.url, name: m.description })),
      tag: [...mentions].map(([href, name]) => ({ type: 'Mention', href, ...(name ? { name } : {}) })),
    };
  }
  async document(url: URL) {
    const path = url.pathname,
      view = new Network(this.db, 0, this.origin);
    if (path === '/.well-known/webfinger') {
      const [resource, host] = String(url.searchParams.get('resource')).split('@');
      check(resource?.startsWith('acct:') && host === new URL(this.origin).host, 'Unknown address', 404);
      const name = handle(resource!.slice(5)),
        id = await this.local(await this.find(name));
      return {
        subject: 'acct:' + name + '@' + host,
        aliases: [id],
        links: [{ rel: 'self', type: 'application/activity+json', href: id }],
      };
    }
    if (path.startsWith('/objects/')) {
      const s = await view.status(await view.get(integer(path.slice(9))));
      check(
        s.visibility === 'public' && !s.reblog && !(await this.remote(+s.account.id)),
        'Object not found',
        404,
      );
      return { '@context': context, ...(await this.note(s)) };
    }
    const match = /^\/users\/(\w+)(?:\/(outbox|followers|following))?$/.exec(path);
    check(match, 'Not found', 404);
    const uid = await this.find(match[1]!),
      id = await this.local(uid),
      a = await view.account(uid);
    if (match[2]) {
      const kind = match[2],
        items =
          kind === 'outbox'
            ? await Promise.all(
                (
                  await view.feed(
                    new URLSearchParams(),
                    "p.author=$3 AND p.visibility='public' AND p.boost IS NULL",
                    [uid],
                  )
                ).map(async (s) => ({
                  type: 'Create',
                  id: (await this.uri(+s.id)) + '/create',
                  actor: id,
                  object: await this.note(s),
                  to: [everyone],
                })),
              )
            : undefined;
      return {
        '@context': context,
        id: id + '/' + kind,
        type: 'OrderedCollection',
        totalItems: items?.length ?? (kind === 'followers' ? a.followers_count : a.following_count),
        ...(items ? { orderedItems: items } : {}),
      };
    }
    return {
      '@context': [context, 'https://w3id.org/security/v1'],
      id,
      type: 'Service',
      preferredUsername: a.username,
      name: a.display_name,
      summary: html(a.bio),
      url: a.url,
      inbox: id + '/inbox',
      outbox: id + '/outbox',
      followers: id + '/followers',
      following: id + '/following',
      publicKey: { id: id + '#main-key', owner: id, publicKeyPem: (await this.keys(uid)).pem },
    };
  }
  private async fetchActor(uri: string) {
    const url = address(uri);
    check(url.origin !== this.origin, 'Expected a remote actor');
    const data = await this.transport.request(url);
    const key = object(data.publicKey),
      inbox = address(data.inbox);
    check(
      data.id === uri &&
        key.owner === uri &&
        address(key.id).origin === url.origin &&
        inbox.origin === url.origin,
      'Inconsistent actor identity',
      403,
    );
    this.transport.allow(inbox);
    const username = handle(data.preferredUsername);
    return {
      username: username + '@' + url.host,
      uri,
      inbox: inbox.href,
      keyId: String(key.id),
      pem: field(key.publicKeyPem, 8192, 'Public key', true),
      display: plain(data.name, 50) || username,
      bio: plain(data.summary, 500),
    };
  }
  private async remember(a: Awaited<ReturnType<Federation['fetchActor']>>) {
    const existing = await this.db.one('SELECT account FROM remote WHERE uri=$1', a.uri);
    if (existing) {
      await this.db.run(
        'UPDATE remote SET inbox=$1,key_id=$2,pem=$3 WHERE account=$4',
        a.inbox,
        a.keyId,
        a.pem,
        existing.account!,
      );
      await this.db.run(
        'UPDATE accounts SET display_name=$1,bio=$2 WHERE id=$3',
        a.display,
        a.bio,
        existing.account!,
      );
      return Number(existing.account);
    }
    check(
      !(await this.db.one('SELECT id FROM accounts WHERE username=$1', a.username)),
      'Remote address already linked',
      409,
    );
    const id = Number(
      (
        await this.db.run(
          'INSERT INTO accounts(username,display_name,bio,avatar,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
          a.username,
          a.display,
          a.bio,
          a.username.length % 12,
          iso(),
        )
      ).id,
    );
    await this.db.run('INSERT INTO remote VALUES($1,$2,$3,$4,$5)', id, a.uri, a.inbox, a.keyId, a.pem);
    return id;
  }
  async resolve(acct: string) {
    const [name, host, ...extra] = acct.replace(/^@/, '').toLowerCase().split('@');
    check(host && extra.length === 0 && /^[a-z0-9.\-:\[\]]+$/.test(host), 'Use name@server');
    const subject = 'acct:' + handle(name) + '@' + host;
    if (host === new URL(this.origin).host) return await this.find(name!);
    const peer = [...this.transport.peers].find((p) => new URL(p).host === host) ?? 'https://' + host;
    const url = new URL('/.well-known/webfinger', peer);
    url.searchParams.set('resource', subject);
    const data = await this.transport.request(url);
    check(data.subject === subject && Array.isArray(data.links), 'Address not found', 404);
    const link = data.links.find((l) => l?.rel === 'self' && typeof l.href === 'string');
    check(link && address(link.href).origin === url.origin, 'Untrusted discovery link', 403);
    const actor = await this.fetchActor(link.href);
    check(actor.username === name + '@' + host, 'Actor mismatch', 403);
    check(!this.stopped, 'Server closing', 503);
    return await this.db.tx(async () => await this.remember(actor));
  }
  private async queue(owner: number, target: number, type: string, value: unknown, extra: Input = {}) {
    const actor = await this.local(owner),
      id = actor + '/activities/' + randomUUID();
    const payload = { '@context': context, id, actor, type, object: value, ...extra };
    await this.db.run(
      'INSERT INTO deliveries(owner,target,payload,due) VALUES($1,$2,$3,$4)',
      owner,
      target,
      JSON.stringify(payload),
      Date.now(),
    );
    return id;
  }
  async follow(n: Network, id: number, action: string) {
    const other = await this.remote(id);
    if (!other) return await n.relate(id, action);
    const actor = n.signed(),
      rel = await n.account(id);
    const prev = await this.db.one(
      'SELECT activity FROM subscriptions WHERE actor=$1 AND target=$2',
      actor,
      id,
    );
    if (action === 'follow') {
      check(!rel.blocking && !rel.blocked_by, 'Follow unavailable', 403);
      if (!prev) {
        const activity = await this.queue(actor, id, 'Follow', other.uri);
        await this.db.run('INSERT INTO subscriptions VALUES($1,$2,$3)', actor, id, activity);
      }
    } else {
      if (prev && (action === 'unfollow' || action === 'block')) {
        await this.queue(actor, id, 'Undo', {
          id: prev.activity,
          actor: await this.local(actor),
          type: 'Follow',
          object: other.uri,
        });
        await this.db.run('DELETE FROM subscriptions WHERE actor=$1 AND target=$2', actor, id);
      }
      await n.relate(id, action);
    }
    return { id: String(id), ...(await n.relationship(id)) };
  }
  async publish(s: Status, type: 'Create' | 'Update' | 'Delete') {
    if (s.visibility !== 'public' || s.reblog) return;
    const author = +s.account.id;
    if (type === 'Create') {
      await this.db.run(
        `INSERT INTO recipients SELECT $1,r.actor FROM relations r JOIN remote a ON r.actor=a.account WHERE r.target=$2 AND r.kind='follow' ON CONFLICT DO NOTHING`,
        s.id,
        author,
      );
      if (s.in_reply_to_id)
        await this.db.run(
          'INSERT INTO recipients SELECT $1,author FROM posts WHERE id=$2 AND author IN (SELECT account FROM remote) ON CONFLICT DO NOTHING',
          s.id,
          s.in_reply_to_id,
        );
    }
    const note = await this.note(s);
    const added = new Set<number>();
    if (type !== 'Delete') {
      for (const tag of note.tag) {
        const recipient = await this.db.one(
          'INSERT INTO recipients SELECT $1,account FROM remote WHERE uri=$2 ON CONFLICT DO NOTHING RETURNING target',
          s.id,
          tag.href,
        );
        if (recipient) added.add(Number(recipient.target));
      }
    }
    for (const row of await this.db.all('SELECT target FROM recipients WHERE post=$1', s.id)) {
      const target = Number(row.target);
      const rel = await new Network(this.db, author, this.origin).relationship(target);
      if (type !== 'Delete' && (rel.blocking || rel.blocked_by)) continue;
      // A recipient first mentioned by an edit needs the full Create before future Updates.
      await this.queue(
        author,
        target,
        added.has(target) ? 'Create' : type,
        type === 'Delete' ? note.id : note,
        {
          to: note.to,
          cc: note.cc,
        },
      );
    }
  }
  async react(n: Network, id: number, action: string) {
    const p = await n.get(id),
      old = await n.status(p);
    const updated = await n.interact(id, action);
    if (old.favourited !== updated.favourited && (await this.remote(Number(p.author)))) {
      const value = { type: 'Like', actor: await this.local(n.me), object: await this.uri(id) };
      await this.queue(
        n.me,
        Number(p.author),
        updated.favourited ? 'Like' : 'Undo',
        updated.favourited ? value.object : value,
      );
    }
    return updated;
  }
  async flush() {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const jobs = await this.db.all(
        `SELECT d.*,r.inbox FROM deliveries d JOIN remote r ON r.account=d.target
 WHERE attempts<12 AND due<=$1 AND NOT EXISTS (SELECT 1 FROM deliveries x WHERE x.target=d.target AND x.id<d.id AND x.attempts<12) ORDER BY d.id LIMIT 8`,
        Date.now(),
      );
      await Promise.all(
        jobs.map(async (job) => {
          try {
            const url = address(job.inbox),
              raw = String(job.payload);
            const actor = await this.local(Number(job.owner)),
              key = await this.keys(Number(job.owner));
            const activity = JSON.parse(raw);
            if (
              !['Delete', 'Undo'].includes(activity.type) &&
              (await this.db.one(
                "SELECT 1 FROM relations WHERE kind='block' AND actor=$1 AND target=$2",
                job.owner!,
                job.target!,
              ))
            ) {
              await this.db.run('DELETE FROM deliveries WHERE id=$1', job.id!);
              return;
            }
            await this.transport.request(url, raw, signingHeaders(url, raw, actor, key.secret));
            if (!this.stopped) await this.db.run('DELETE FROM deliveries WHERE id=$1', job.id!);
          } catch (e) {
            if (!this.stopped)
              await this.db.run(
                'UPDATE deliveries SET attempts=attempts+1,due=$1,error=$2 WHERE id=$3',
                Date.now() + Math.min(3600000, 1000 * 2 ** Number(job.attempts)),
                e instanceof ApiError ? e.message : 'Delivery failed',
                job.id!,
              );
          }
        }),
      );
    } finally {
      this.running = false;
    }
  }
  async receive(req: IncomingMessage, name: string) {
    const recipient = await this.find(name),
      target = await this.local(recipient);
    check(req.headers.host === new URL(this.origin).host, 'Incorrect inbox host', 401);
    const { raw, value: a } = await readObject(req);
    const actor = field(a.actor, 2048, 'Actor', true);
    check(address(a.id).origin === address(actor).origin, 'Activity origin mismatch', 403);
    this.transport.allow(address(actor));
    const known = await this.db.one('SELECT * FROM remote WHERE uri=$1', actor);
    const profile = known ? null : await this.fetchActor(actor);
    signature(req, raw, profile?.keyId ?? String(known?.key_id), profile?.pem ?? String(known?.pem));
    check(!this.stopped, 'Server closing', 503);
    await this.db.tx(async () => {
      const from = profile ? await this.remember(profile) : Number(known!.account);
      const remote = new Network(this.db, from, this.origin);
      await remote.account(from);
      const rel = await remote.relationship(recipient);
      check(!rel.blocked_by && !rel.blocking, 'Delivery unavailable', 403);
      if (
        !(
          await this.db.run(
            'INSERT INTO received VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            String(a.id),
            from,
            iso(),
          )
        ).changes
      )
        return;
      if (a.type === 'Follow') {
        check(a.object === target, 'Wrong follow target');
        await remote.relate(recipient, 'follow');
        await this.queue(recipient, from, 'Accept', a);
        return;
      }
      if (a.type === 'Accept' || a.type === 'Reject') {
        const ref = typeof a.object === 'string' ? a.object : object(a.object).id;
        check(
          await this.db.one(
            'SELECT 1 FROM subscriptions WHERE actor=$1 AND target=$2 AND activity=$3',
            recipient,
            from,
            String(ref),
          ),
          'Unknown follow request',
        );
        if (a.type === 'Accept') await new Network(this.db, recipient, this.origin).relate(from, 'follow');
        else {
          await this.db.run('DELETE FROM subscriptions WHERE actor=$1 AND target=$2', recipient, from);
          await new Network(this.db, recipient, this.origin).relate(from, 'unfollow');
        }
        return;
      }
      if (a.type === 'Undo') {
        const item = object(a.object);
        check(item.actor === actor, 'Incorrect actor', 403);
        if (item.type === 'Follow' && item.object === target) {
          await remote.relate(recipient, 'unfollow');
          return;
        }
        check(item.type === 'Like', 'Unsupported undo');
      }
      if (a.type === 'Like' || a.type === 'Undo') {
        const uri = a.type === 'Like' ? a.object : object(a.object).object;
        const p = await this.lookup(uri);
        check(p && p.author === recipient && p.visibility === 'public', 'Unknown favourite target', 404);
        await remote.interact(Number(p.id), a.type === 'Like' ? 'favourite' : 'unfavourite');
        return;
      }
      if (a.type === 'Delete') {
        const uri = typeof a.object === 'string' ? a.object : object(a.object).id;
        await this.db.run(
          'DELETE FROM posts WHERE author=$1 AND id=(SELECT post FROM objects WHERE uri=$2)',
          from,
          String(uri),
        );
        return;
      }
      check(a.type === 'Create' || a.type === 'Update', 'Unsupported activity');
      const note = object(a.object);
      check(
        note.type === 'Note' &&
          note.attributedTo === actor &&
          address(note.id).origin === address(actor).origin,
        'Invalid note attribution',
        403,
      );
      check(list(note.to).includes(everyone), 'Only public notes are accepted', 403);
      const parent = note.inReplyTo ? await this.lookup(note.inReplyTo) : undefined;
      const existing = await this.lookup(note.id);
      const mentioned =
        list(note.tag).some((tag) => tag?.type === 'Mention' && tag.href === target) &&
        [...list(note.to), ...list(note.cc)].includes(target);
      check(
        mentioned ||
          rel.followed_by ||
          (parent?.author === recipient && parent.visibility === 'public') ||
          existing?.author === from,
        'Expected a followed author or a reply',
        403,
      );
      const text =
        plain(note.content, 5000) ||
        list(note.attachment)
          .filter(Boolean)
          .map((m) => field(m.url, 2048, 'Attachment URL'))
          .join('\n')
          .slice(0, 5000);
      check(text, 'Expected text');
      let post: number;
      if (existing) {
        check(existing.author === from, 'Incorrect object owner', 403);
        post = Number(existing.id);
        if (a.type === 'Update')
          await this.db.run('UPDATE posts SET text=$1,edited_at=$2 WHERE id=$3', text, iso(), post);
      } else {
        check(a.type === 'Create', 'Unknown note', 404);
        const s = await remote.post({ status: text, community: 'general', in_reply_to_id: parent?.id });
        post = Number(s.id);
        if (note.inReplyTo && !parent) await this.db.run('UPDATE posts SET is_reply=1 WHERE id=$1', post);
        await this.db.run('INSERT INTO objects VALUES($1,$2)', String(note.id), post);
      }
      for (const tag of list(note.tag)) {
        if (
          tag?.type !== 'Mention' ||
          typeof tag.href !== 'string' ||
          !tag.href.startsWith(this.origin + '/users/')
        )
          continue;
        const account = await this.db.one(
          'SELECT id FROM accounts WHERE username=$1 AND disabled=0',
          tag.href.slice(this.origin.length + 7),
        );
        if (
          account &&
          account.id !== parent?.author &&
          [...list(note.to), ...list(note.cc)].includes(tag.href)
        )
          await remote.mention(Number(account.id), post);
      }
    });
  }
  private async lookup(uri: unknown) {
    const value = field(uri, 2048, 'Object ID', true);
    if (value.startsWith(this.origin + '/objects/'))
      return await this.db.one(
        'SELECT * FROM posts WHERE id=$1 AND id NOT IN (SELECT post FROM objects)',
        integer(value.slice(this.origin.length + 9)),
      );
    return await this.db.one('SELECT p.* FROM objects o JOIN posts p ON p.id=o.post WHERE o.uri=$1', value);
  }
}
