import type { Param } from './store.js';
import { Store, check, field, handle, iso, tokenHash, type Input, type Row } from './store.js';

export const html = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '<br />');
export function integer(value: unknown, upper = Number.MAX_SAFE_INTEGER) {
  check(
    (typeof value === 'string' || typeof value === 'number') &&
      /^\d+$/.test(String(value)) &&
      Number.isSafeInteger(+value) &&
      +value > 0 &&
      +value <= upper,
    'Expected a positive integer up to ' + upper,
  );
  return +value;
}
export function page(q: URLSearchParams) {
  const limit = integer(q.get('limit') ?? 20, 80),
    max = integer(q.get('max_id') ?? Number.MAX_SAFE_INTEGER),
    since = q.has('since_id') ? integer(q.get('since_id')) : 0;
  return { limit, max, since };
}
export class Network {
  constructor(
    readonly db: Store,
    readonly me: number,
    readonly origin: string,
  ) {}
  signed() {
    check(this.me, 'Sign in to continue', 401);
    return this.me;
  }
  async account(id: number) {
    const a = await this.db.one(
      `SELECT a.*,
 (SELECT count(*) FROM relations WHERE actor=a.id AND kind='follow') following_count,
 (SELECT count(*) FROM relations WHERE target=a.id AND kind='follow') followers_count,
 (SELECT count(*) FROM posts WHERE author=a.id) statuses_count
 FROM accounts a WHERE id=$1 AND disabled=0`,
      id,
    );
    check(a, 'Account not found', 404);
    return {
      id: String(id),
      username: String(a.username),
      acct: String(a.username),
      display_name: String(a.display_name),
      bio: String(a.bio),
      note: html(String(a.bio)),
      bot: true,
      locked: false,
      created_at: String(a.created_at),
      url: this.origin + '/#/profile/' + id,
      avatar_index: Number(a.avatar),
      avatar: this.origin + '/logo.svg',
      followers_count: Number(a.followers_count),
      following_count: Number(a.following_count),
      statuses_count: Number(a.statuses_count),
      ...(await this.relationship(id)),
    };
  }
  async relationship(id: number) {
    const relations = await this.db.all(
      'SELECT * FROM relations WHERE (actor=$1 AND target=$2) OR (actor=$3 AND target=$4)',
      this.me,
      id,
      id,
      this.me,
    );
    const has = (kind: string, actor = this.me) =>
      relations.some((r) => r.kind === kind && r.actor === actor);
    const requested =
      !has('follow') &&
      !!(await this.db.one('SELECT 1 FROM subscriptions WHERE actor=$1 AND target=$2', this.me, id));
    return {
      requested,
      following: has('follow'),
      followed_by: has('follow', id),
      blocking: has('block'),
      blocked_by: has('block', id),
      muting: has('mute'),
    };
  }
  async notify(recipient: number, type: string, post: number | null = null) {
    if (!recipient || recipient === this.me) return;
    const rel = await this.relationship(recipient);
    if (
      rel.blocking ||
      rel.blocked_by ||
      (await this.db.one(
        "SELECT 1 FROM relations WHERE actor=$1 AND target=$2 AND kind='mute'",
        recipient,
        this.me,
      ))
    )
      return;
    await this.db.run(
      'INSERT INTO notifications(recipient,actor,type,post,created_at) VALUES($1,$2,$3,$4,$5)',
      recipient,
      this.me,
      type,
      post,
      iso(),
    );
  }
  async relate(id: number, action: string) {
    this.signed();
    check(id !== this.me, 'Choose another account');
    const other = await this.account(id);
    const kind = action.replace(/^un/, '');
    check(['follow', 'block', 'mute'].includes(kind), 'Unknown relationship');
    if (action.startsWith('un'))
      await this.db.run('DELETE FROM relations WHERE actor=$1 AND target=$2 AND kind=$3', this.me, id, kind);
    else {
      if (kind === 'follow') check(!other.blocking && !other.blocked_by, 'Follow unavailable', 403);
      const added = (
        await this.db.run('INSERT INTO relations VALUES($1,$2,$3) ON CONFLICT DO NOTHING', this.me, id, kind)
      ).changes;
      if (kind === 'follow' && added) await this.notify(id, 'follow');
      if (kind === 'block') {
        await this.db.run(
          "DELETE FROM relations WHERE kind='follow' AND ((actor=$1 AND target=$2) OR (actor=$3 AND target=$4))",
          this.me,
          id,
          id,
          this.me,
        );
        await this.db.run(
          'DELETE FROM notifications WHERE (recipient=$1 AND actor=$2) OR (recipient=$3 AND actor=$4)',
          this.me,
          id,
          id,
          this.me,
        );
      }
      if (kind === 'mute')
        await this.db.run('DELETE FROM notifications WHERE recipient=$1 AND actor=$2', this.me, id);
    }
    return { id: String(id), ...(await this.relationship(id)) };
  }
  async communities() {
    return (
      await this.db.all(
        `SELECT c.*, (SELECT count(*) FROM members WHERE community=c.name) members_count,
 (SELECT count(*) FROM posts p JOIN accounts a ON p.author=a.id WHERE community=c.name AND visibility='public' AND disabled=0 AND boost IS NULL) posts_count,
 EXISTS(SELECT 1 FROM members WHERE account=$1 AND community=c.name) joined FROM communities c ORDER BY members_count DESC,posts_count DESC,c.name`,
        this.me,
      )
    ).map((r) => ({
      name: String(r.name),
      description: String(r.description),
      members_count: Number(r.members_count),
      posts_count: Number(r.posts_count),
      joined: Boolean(r.joined),
    }));
  }
  async community(name: string) {
    const c = (await this.communities()).find((c) => c.name === name);
    check(c, 'Community not found', 404);
    return c;
  }
  async join(name: string, join = true) {
    this.signed();
    await this.community(name);
    await this.db.run(
      join
        ? 'INSERT INTO members VALUES($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM members WHERE community=$1 AND account=$2',
      name,
      this.me,
    );
    return await this.community(name);
  }
  async createCommunity(body: Input) {
    this.signed();
    const name = handle(body.name),
      description = field(body.description, 240, 'Description', true);
    check(
      !(await this.db.one('SELECT 1 FROM communities WHERE name=$1', name)),
      'Community already exists',
      409,
    );
    await this.db.run('INSERT INTO communities VALUES($1,$2,$3,$4)', name, description, this.me, iso());
    return await this.join(name);
  }
  // Apply the same visibility rules to original posts and their boosts before pagination.
  visible(includeMuted = false) {
    const exclude = (column: string) =>
      `${column} NOT IN (SELECT target FROM relations WHERE actor=${this.me} AND kind IN ('block'${includeMuted ? '' : ",'mute'"}) UNION SELECT actor FROM relations WHERE target=${this.me} AND kind='block' UNION SELECT id FROM accounts WHERE disabled=1)`;
    return `${exclude('p.author')} AND (p.boost IS NULL OR EXISTS(SELECT 1 FROM posts original WHERE original.id=p.boost AND ${exclude('original.author')}))`;
  }
  async get(id: number) {
    const p = await this.db.one('SELECT p.* FROM posts p WHERE p.id=$1 AND ' + this.visible(true), id);
    check(p, 'Post not found', 404);
    return p;
  }
  attachment(r: Row) {
    const url = this.origin + '/media/' + r.id;
    return { id: String(r.id), type: 'image', url, preview_url: url, description: r.description };
  }
  async status(p: Row): Promise<Status> {
    const id = Number(p.id),
      account = await this.account(Number(p.author));
    const counts = (await this.db.one(
      `SELECT
 (SELECT count(*) FROM posts WHERE parent=$1) replies,
 (SELECT count(*) FROM posts WHERE boost=$1) boosts,
 (SELECT count(*) FROM marks WHERE post=$1 AND kind='favourite') likes,
 EXISTS(SELECT 1 FROM posts WHERE boost=$1 AND author=$2) boosted`,
      id,
      this.me,
    ))!;
    const marks = (await this.db.all('SELECT kind FROM marks WHERE actor=$1 AND post=$2', this.me, id)).map(
      (m) => m.kind,
    );
    const text = String(p.text),
      url = this.origin + '/#/post/' + id;
    const uri = String(
      (await this.db.one('SELECT uri FROM objects WHERE post=$1', id))?.uri ?? this.origin + '/objects/' + id,
    );
    return {
      id: String(id),
      created_at: String(p.created_at),
      edited_at: p.edited_at as string | null,
      account,
      visibility: String(p.visibility),
      community: String(p.community),
      text,
      content: '<p>' + html(text) + '</p>',
      url,
      uri,
      in_reply_to_id: p.parent ? String(p.parent) : null,
      reblog: p.boost ? await this.status(await this.get(Number(p.boost))) : null,
      media_attachments: (
        await this.db.all('SELECT id,description FROM media WHERE post=$1 ORDER BY id', id)
      ).map((m) => this.attachment(m)),
      replies_count: Number(counts.replies),
      reblogs_count: Number(counts.boosts),
      favourites_count: Number(counts.likes),
      favourited: marks.includes('favourite'),
      bookmarked: marks.includes('bookmark'),
      reblogged: Boolean(counts.boosted),
      sensitive: false,
      spoiler_text: '',
      tags: [...text.matchAll(/(?:^|\s)#([\p{L}\p{N}_]+)/gu)].map((m) => ({
        name: m[1]!,
        url: this.origin + '/#/search/' + encodeURIComponent('#' + m[1]),
      })),
    };
  }
  async feed(q: URLSearchParams, where: string, args: Param[] = [], ranked = false) {
    const { limit, max, since } = page(q);
    const order = ranked
      ? "(SELECT count(*) FROM marks WHERE post=p.id AND kind='favourite')+(SELECT count(*) FROM posts WHERE parent=p.id OR boost=p.id) DESC,"
      : '';
    return await Promise.all(
      (
        await this.db.all(
          `SELECT p.* FROM posts p WHERE p.id<$1 AND p.id>$2 AND ${this.visible()} AND (${where}) ORDER BY ${order} p.id DESC LIMIT $${args.length + 3}`,
          max,
          since,
          ...args,
          limit,
        )
      ).map(async (p) => await this.status(p)),
    );
  }
  async context(id: number) {
    await this.get(id);
    const tree = async (up: boolean) =>
      await Promise.all(
        (
          await this.db.all(
            `WITH RECURSIVE tree(id,depth) AS (SELECT $1::bigint,0 UNION ALL SELECT ${up ? 't.parent' : 't.id'},depth+1 FROM posts t JOIN tree ON ${up ? 't.id' : 't.parent'}=tree.id WHERE depth<100)
 SELECT p.* FROM posts p JOIN tree ON tree.id=p.id WHERE depth>0 AND ${this.visible()} ORDER BY p.id LIMIT 500`,
            id,
          )
        ).map(async (r) => await this.status(r)),
      );
    return { ancestors: await tree(true), descendants: await tree(false) };
  }
  async post(body: Input, key?: string, created?: (s: Status) => Promise<void> | undefined) {
    this.signed();
    if (key) {
      check(key.length <= 255, 'Idempotency key too long');
      await this.db.run('DELETE FROM requests WHERE created<$1', Date.now() - 3600000);
      const prev = await this.db.one('SELECT * FROM requests WHERE actor=$1 AND key=$2', this.me, key);
      if (prev) {
        check(prev.digest === tokenHash(JSON.stringify(body)), 'Key already used for another request', 409);
        return await this.status(await this.get(Number(prev.post)));
      }
    }
    const text = field(body.status ?? body.text, 5000, 'Post');
    const parent = body.in_reply_to_id != null ? await this.get(integer(body.in_reply_to_id)) : undefined;
    check(!parent?.boost, 'Reply to the original post');
    const community = handle(parent?.community ?? body.community ?? 'general');
    check(
      await this.db.one('SELECT 1 FROM communities WHERE name=$1', community),
      'Community not found',
      404,
    );
    const visibility = body.visibility ?? parent?.visibility ?? 'public';
    check(visibility === 'public' || visibility === 'unlisted', 'Choose public or unlisted visibility');
    check(
      !body.spoiler_text && !body.sensitive && !body.poll && !body.scheduled_at,
      'This server supports plain text and images',
    );
    check(parent?.visibility !== 'unlisted' || visibility === 'unlisted', 'Keep this thread unlisted');
    const media = body.media_ids ?? [];
    check(Array.isArray(media) && media.length <= 4, 'Attach up to 4 images');
    check(text || media.length, 'Write something or attach an image');
    const id = Number(
      (
        await this.db.run(
          'INSERT INTO posts(author,text,community,parent,visibility,created_at,is_reply) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
          this.me,
          text,
          community,
          parent?.id ?? null,
          visibility,
          iso(),
          parent ? 1 : 0,
        )
      ).id,
    );
    for (const m of media)
      check(
        (
          await this.db.run(
            'UPDATE media SET post=$1 WHERE id=$2 AND owner=$3 AND post IS NULL',
            id,
            integer(m),
            this.me,
          )
        ).changes,
        'Image unavailable',
      );
    if (key)
      await this.db.run(
        'INSERT INTO requests VALUES($1,$2,$3,$4,$5)',
        this.me,
        key,
        id,
        tokenHash(JSON.stringify(body)),
        Date.now(),
      );
    if (parent) await this.notify(Number(parent.author), 'reply', id);
    if (!(await this.db.one('SELECT 1 FROM remote WHERE account=$1', this.me)))
      await this.mentions(text, id, Number(parent?.author));
    const result = await this.status(await this.get(id));
    await created?.(result);
    return result;
  }
  async mentions(text: string, id: number, exclude: number) {
    for (const name of new Set(
      Array.from(text.matchAll(/(?:^|\s)@([a-zA-Z][a-zA-Z0-9_]{1,29})\b(?!@)/g), (m) => m[1]!.toLowerCase()),
    )) {
      const a = await this.db.one('SELECT id FROM accounts WHERE username=$1 AND disabled=0', name);
      if (
        a &&
        a.id !== exclude &&
        !(await this.db.one(
          "SELECT id FROM notifications WHERE post=$1 AND recipient=$2 AND type='mention'",
          id,
          a.id!,
        ))
      )
        await this.notify(Number(a.id), 'mention', id);
    }
  }
  async interact(id: number, action: string) {
    this.signed();
    const p = await this.get(id);
    check(!p.boost, 'Use the original status ID');
    const remove = action.startsWith('un'),
      kind = action.replace(/^un/, '');
    let added = false;
    if (kind === 'reblog') {
      check(p.visibility === 'public', 'Only public posts can be boosted');
      if (remove) await this.db.run('DELETE FROM posts WHERE author=$1 AND boost=$2', this.me, id);
      else
        added = !!(
          await this.db.run(
            "INSERT INTO posts(author,boost,text,community,visibility,created_at) VALUES($1,$2,'',$3,'public',$4) ON CONFLICT DO NOTHING",
            this.me,
            id,
            p.community!,
            iso(),
          )
        ).changes;
    } else {
      check(['favourite', 'bookmark'].includes(kind), 'Unknown action');
      if (remove)
        await this.db.run('DELETE FROM marks WHERE actor=$1 AND post=$2 AND kind=$3', this.me, id, kind);
      else
        added = !!(
          await this.db.run('INSERT INTO marks VALUES($1,$2,$3) ON CONFLICT DO NOTHING', this.me, id, kind)
        ).changes;
    }
    if (added && kind !== 'bookmark') await this.notify(Number(p.author), kind, id);
    if (remove)
      await this.db.run(
        'DELETE FROM notifications WHERE actor=$1 AND post=$2 AND type=$3',
        this.me,
        id,
        kind,
      );
    return await this.status(p);
  }
}
export interface Status {
  id: string;
  created_at: string;
  edited_at: string | null;
  account: Awaited<ReturnType<Network['account']>>;
  visibility: string;
  community: string;
  text: string;
  content: string;
  url: string;
  uri: string;
  in_reply_to_id: string | null;
  reblog: Status | null;
  media_attachments: ReturnType<Network['attachment']>[];
  replies_count: number;
  reblogs_count: number;
  favourites_count: number;
  favourited: boolean;
  bookmarked: boolean;
  reblogged: boolean;
  sensitive: boolean;
  spoiler_text: string;
  tags: { name: string; url: string }[];
}
