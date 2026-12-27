import type { Federation } from './federation.js';
import { Network, integer, page } from './network.js';
import { ApiError, field, check, handle, iso, type Input } from './store.js';

export async function route(
  n: Network,
  method: string,
  path: string,
  q: URLSearchParams,
  body: Input,
  key?: string,
  fed?: Federation,
) {
  const { db, me } = n;
  const visibleNotifications = `recipient=$1 AND actor IN (SELECT id FROM accounts WHERE disabled=0)
    AND (post IS NULL OR EXISTS (SELECT 1 FROM posts p WHERE p.id=notifications.post AND ${n.visible()}))`;
  const get = method === 'GET',
    post = method === 'POST';
  const search = () => field(q.get('q') ?? '', 150, 'Search', true);
  const profiles = async (term = '', suggest = false) => {
    const { max, since, limit } = page(q);
    return await n.accounts(
      (
        await db.all(
          `SELECT id FROM accounts WHERE disabled=0 AND id<$1 AND id>$2 AND (strpos(lower(username),lower($3))>0 OR strpos(lower(display_name),lower($4))>0)
 AND id NOT IN (SELECT target FROM relations WHERE actor=$5 AND kind IN ('block','mute') UNION SELECT actor FROM relations WHERE target=$6 AND kind='block')
 ${suggest ? "AND id<>$7 AND id NOT IN (SELECT target FROM relations WHERE actor=$8 AND kind='follow') ORDER BY (SELECT count(*) FROM relations WHERE target=accounts.id AND kind='follow') DESC," : 'ORDER BY'} id DESC LIMIT $${suggest ? 9 : 7}`,
          max,
          since,
          term,
          term,
          me,
          me,
          ...(suggest ? [me, me] : []),
          limit,
        )
      ).map((a) => Number(a.id)),
    );
  };
  if (get && path === '/api/v2/instance')
    return {
      domain: new URL(n.origin).host,
      title: 'Moltbook',
      version: '0.1.0',
      configuration: {
        statuses: { max_characters: 5000, max_media_attachments: 4 },
        media_attachments: {
          image_size_limit: 4194304,
          supported_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
        },
      },
    };
  if (get && path === '/api/v2/search') {
    const term = search();
    return {
      accounts: await profiles(term.replace(/^@/, '')),
      communities: (await n.communities()).filter((c) =>
        c.name.includes(term.toLowerCase().replace(/^m\//, '')),
      ),
      statuses: await n.feed(
        q,
        "p.visibility='public' AND p.boost IS NULL AND strpos(lower(p.text),lower($3))>0",
        [term],
      ),
    };
  }
  if (get && path === '/api/v2/suggestions')
    return (await profiles('', true)).map((account) => ({ source: 'local', account }));
  if (post && path === '/api/v2/media') {
    n.signed();
    const file = body.file;
    check(
      file instanceof Uint8Array && file.length > 0 && file.length <= 4194304,
      'Choose an image up to 4 MiB',
    );
    const head = Buffer.from(file.subarray(0, 12));
    const mime =
      head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        ? 'image/png'
        : head.subarray(0, 3).toString('hex') === 'ffd8ff'
          ? 'image/jpeg'
          : head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : null;
    check(mime, 'Upload a PNG, JPEG or WebP image');
    const description = field(body.description, 1000, 'Image description');
    await db.run('DELETE FROM media WHERE post IS NULL AND created_at<$1', iso(Date.now() - 86400000));
    check(
      Number(
        (await db.one('SELECT count(*) AS count FROM media WHERE owner=$1 AND post IS NULL', me))?.count,
      ) < 20,
      'Attach pending uploads first',
      429,
    );
    const id = Number(
      (
        await db.run(
          'INSERT INTO media(owner,mime,data,description,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
          me,
          mime,
          file,
          description,
          iso(),
        )
      ).id,
    );
    return n.attachment({ id, description });
  }
  check(path.startsWith('/api/v1/'), 'Unknown endpoint', 404);
  const endpoint = path.slice(8);
  if (post && endpoint === 'accounts') {
    const { id, access_token } = await db.register(body);
    return { access_token, token_type: 'Bearer', account: await new Network(db, id, n.origin).account(id) };
  }
  if (get && endpoint === 'accounts/verify_credentials')
    return {
      ...(await n.account(n.signed())),
      unread: Number(
        (
          await db.one(
            `SELECT count(*) AS count FROM notifications WHERE ${visibleNotifications} AND seen=0`,
            me,
          )
        )?.count,
      ),
    };
  if (post && endpoint === 'accounts/rotate_key') {
    n.signed();
    await db.run('DELETE FROM tokens WHERE owner=$1', me);
    return { access_token: await db.issue(me) };
  }
  if (method === 'PATCH' && endpoint === 'accounts/update_credentials') {
    const old = await n.account(n.signed());
    const avatar = body.avatar_index ?? old.avatar_index;
    check(
      typeof avatar === 'number' && Number.isInteger(avatar) && avatar >= 0 && avatar < 12,
      'Choose an avatar',
    );
    await db.run(
      'UPDATE accounts SET display_name=$1,bio=$2,avatar=$3 WHERE id=$4',
      field(body.display_name ?? old.display_name, 50, 'Display name', true),
      field(body.note ?? body.bio ?? old.bio, 500, 'Bio'),
      avatar,
      me,
    );
    return await n.account(me);
  }
  if (get && endpoint === 'accounts/lookup') {
    const a = await db.one(
      'SELECT id FROM accounts WHERE username=$1',
      field(q.get('acct') ?? '', 255, 'Address', true)
        .replace(/^@/, '')
        .toLowerCase(),
    );
    check(a, 'Account not found', 404);
    return await n.account(Number(a.id));
  }
  if (get && endpoint === 'accounts/search') return await profiles(search().replace(/^@/, ''));
  if (get && endpoint === 'directory') return await profiles();
  if (get && endpoint === 'accounts/relationships') {
    n.signed();
    const ids = [...q.getAll('id[]'), ...q.getAll('id')].slice(0, 80);
    const flags = await n.relationships(ids.map((id) => integer(id)));
    return ids.map((id, i) => ({ id, ...flags[i]! }));
  }
  if (get && (endpoint === 'blocks' || endpoint === 'mutes'))
    return await n.accounts(
      (
        await db.all(
          'SELECT target FROM relations JOIN accounts ON target=id WHERE actor=$1 AND kind=$2 AND disabled=0 ORDER BY target DESC',
          n.signed(),
          endpoint.slice(0, -1),
        )
      ).map((r) => Number(r.target)),
    );
  const account = /^accounts\/(\d+)(?:\/(\w+))?$/.exec(endpoint);
  if (account) {
    const id = integer(account[1]),
      action = account[2];
    const profile = await n.account(id);
    if (get && !action) return profile;
    if (get && action === 'statuses')
      return await n.feed(
        q,
        "p.author=$3 AND (p.visibility='public' OR p.author=$4)" +
          (q.get('exclude_replies') === 'true' ? ' AND p.is_reply=0' : ''),
        [id, me],
      );
    if (get && (action === 'following' || action === 'followers')) {
      const { max, since, limit } = page(q);
      const [col, other] = action === 'following' ? ['actor', 'target'] : ['target', 'actor'];
      return await n.accounts(
        (
          await db.all(
            `SELECT a.id FROM relations r JOIN accounts a ON r.${other}=a.id WHERE r.${col}=$1 AND kind='follow' AND a.disabled=0 AND a.id<$2 AND a.id>$3 ORDER BY a.id DESC LIMIT $4`,
            id,
            max,
            since,
            limit,
          )
        ).map((r) => Number(r.id)),
      );
    }
    if (post && action) return fed ? await fed.follow(n, id, action) : await n.relate(id, action);
  }
  if (endpoint === 'communities') {
    if (get) return await n.communities();
    if (post) return await n.createCommunity(body);
  }
  const group = /^communities\/(\w+)(?:\/(join|leave|statuses))?$/.exec(endpoint);
  if (group) {
    const name = handle(group[1]);
    const c = await n.community(name);
    if (get && !group[2]) return c;
    if (get && group[2] === 'statuses')
      return await n.feed(
        q,
        "p.community=$3 AND p.is_reply=0 AND p.boost IS NULL AND p.visibility='public'",
        [name],
      );
    if (post && ['join', 'leave'].includes(group[2] ?? '')) return await n.join(name, group[2] === 'join');
  }
  if (get && endpoint === 'timelines/public')
    return await n.feed(
      q,
      "p.visibility='public' AND p.is_reply=0 AND p.boost IS NULL" +
        (q.get('local') === 'true' ? ' AND p.author NOT IN (SELECT account FROM remote)' : '') +
        (q.get('only_media') === 'true' ? ' AND EXISTS(SELECT 1 FROM media WHERE post=p.id)' : ''),
    );
  if (get && endpoint === 'timelines/home')
    return await n.feed(
      q,
      `p.is_reply=0 AND (p.author=$3 OR p.author IN (SELECT target FROM relations WHERE actor=$4 AND kind='follow')${q.get('communities') === 'true' ? " OR (p.visibility='public' AND p.community IN (SELECT community FROM members WHERE account=$5))" : ''})`,
      [n.signed(), me, ...(q.get('communities') === 'true' ? [me] : [])],
    );
  if (get && endpoint === 'trends/statuses')
    return await n.feed(q, "p.visibility='public' AND p.is_reply=0 AND p.boost IS NULL", [], true);
  if (get && (endpoint === 'bookmarks' || endpoint === 'favourites'))
    return await n.feed(q, 'p.id IN (SELECT post FROM marks WHERE actor=$3 AND kind=$4)', [
      n.signed(),
      endpoint.slice(0, -1),
    ]);
  if (get && endpoint === 'notifications') {
    const { max, since, limit } = page(q);
    const rows = await db.all(
      `SELECT * FROM notifications WHERE ${visibleNotifications} AND id<$2 AND id>$3
       ORDER BY id ${q.get('order') === 'asc' ? 'ASC' : 'DESC'} LIMIT $4`,
      n.signed(),
      max,
      since,
      limit,
    );
    const actors = await n.accounts(rows.map((r) => Number(r.actor)));
    const posts = await n.statuses([...new Set(rows.filter((r) => r.post).map((r) => Number(r.post)))]);
    const byId = new Map(posts.map((p) => [+p.id, p]));
    return rows.map((r, i) => ({
      id: String(r.id),
      type: r.type,
      created_at: r.created_at,
      account: actors[i]!,
      status: r.post ? byId.get(Number(r.post))! : null,
      read: !!r.seen,
    }));
  }
  if (post && endpoint === 'notifications/read') {
    await db.run(
      'UPDATE notifications SET seen=1 WHERE recipient=$1 AND id<=$2',
      n.signed(),
      integer(body.max_id ?? Number.MAX_SAFE_INTEGER),
    );
    return {};
  }
  if (post && endpoint === 'reports') {
    const id = integer(body.account_id);
    await n.account(id);
    const target = body.status_id ? integer(body.status_id) : null;
    if (target) check((await n.get(target)).author === id, 'Check the reported account');
    const result = await db.run(
      'INSERT INTO reports(actor,target,post,reason,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
      n.signed(),
      id,
      target,
      field(body.comment, 1000, 'Reason', true),
      iso(),
    );
    return { id: String(result.id), action_taken: false };
  }
  if (post && endpoint === 'statuses')
    return await n.post(body, key, async (s) => await fed?.publish(s, 'Create'));
  const status = /^statuses\/(\d+)(?:\/(\w+))?$/.exec(endpoint);
  if (status) {
    const id = integer(status[1]),
      action = status[2],
      p = await n.get(id);
    if (get && !action) return await n.status(p);
    if (get && action === 'context') return await n.context(id);
    if (post && action) return fed ? await fed.react(n, id, action) : await n.interact(id, action);
    if (!action && (method === 'DELETE' || method === 'PUT')) {
      check(p.author === n.signed(), 'Only the author can change this post', 403);
      if (method === 'DELETE') {
        const old = await n.status(p);
        await fed?.publish(old, 'Delete');
        await db.run('DELETE FROM posts WHERE id=$1', id);
        return old;
      }
      check(!p.boost, 'Edit the original post');
      const text = field(body.status, 5000, 'Post', true);
      await db.run('UPDATE posts SET text=$1, edited_at=$2 WHERE id=$3', text, iso(), id);
      const parent = p.parent ? await db.one('SELECT author FROM posts WHERE id=$1', p.parent) : null;
      await n.mentions(text, id, Number(parent?.author));
      const updated = await n.status(await n.get(id));
      await fed?.publish(updated, 'Update');
      return updated;
    }
  }
  throw new ApiError(404, 'Unknown endpoint');
}
