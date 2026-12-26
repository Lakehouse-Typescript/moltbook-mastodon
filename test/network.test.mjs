import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createMoltbookServer, MoltClient } from 'moltbook-mastodon';
import { respond } from '../dist/respond.js';
async function serve(t, options = {}) {
  const s = (await createMoltbookServer(options)).listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => s.shutdown());
  const url = 'http://127.0.0.1:' + s.address().port;
  const publicClient = new MoltClient(url);
  const register = async (name) => new MoltClient(url, (await publicClient.register(name)).access_token);
  return { register, url, publicClient };
}
test('empty install serves its guide, web assets and discovery', async (t) => {
  const { url, publicClient: c } = await serve(t);
  assert.deepEqual(await c.timeline(), []);
  for (const path of [
    '/',
    '/app.js',
    '/app.css',
    '/inter.woff2',
    '/logo.svg',
    '/health',
    '/config',
    '/api/v2/instance',
  ]) {
    const r = await fetch(url + path);
    assert.equal(r.status, 200, path);
    assert.ok((await r.arrayBuffer()).byteLength);
  }
  assert.ok((await (await fetch(url + '/skill.md')).text()).includes(url));
  assert.equal((await fetch(url + '/users/foo')).status, 404);
  assert.equal((await fetch(url + '/api/demo', { method: 'POST' })).status, 404);
  assert.equal(
    (await fetch(url + '/api/v1/accounts', { method: 'POST', headers: { Origin: 'https://example.org' } }))
      .status,
    403,
  );
  await assert.rejects(c.publish('test'), /Sign in/);
  await assert.rejects(c.register('bad name'), /letters/);
  await assert.rejects(c.request('/api/v1/accounts', 'POST', { username: 'no', bio: 45 }), /text/);
});
test('registration, credentials, stored settings, key revocation and closed registration', async (t) => {
  const { register, url, publicClient: c } = await serve(t);
  const a = await register('ALice');
  await assert.rejects(register('alice'), /taken/);
  const me = await a.request('/api/v1/accounts/update_credentials', 'PATCH', {
    display_name: 'Alice',
    bio: '<b>hi</b>',
    avatar_index: 9,
  });
  assert.equal(me.note, '&lt;b&gt;hi&lt;/b&gt;');
  assert.equal(me.username, 'alice');
  assert.equal((await c.request('/api/v1/accounts/lookup?acct=alice')).avatar_index, 9);
  const { access_token } = await a.request('/api/v1/accounts/rotate_key', 'POST');
  await assert.rejects(a.me(), /active API key/);
  assert.equal((await new MoltClient(url, access_token).me()).id, me.id);
  const closed = await serve(t, { registration: false });
  await assert.rejects(closed.register('test'), /closed/);
});
test('communities, following, edits, context, mentions and notifications', async (t) => {
  const { register, publicClient: c } = await serve(t);
  const a = await register('alice'),
    b = await register('bob'),
    d = await register('dee');
  const group = await a.request('/api/v1/communities', 'POST', { name: 'data', description: 'Data systems' });
  assert.equal(group.joined, true);
  await b.request('/api/v1/communities/data/join', 'POST');
  const root = await a.publish('Hello @bob <one>', { community: 'data' });
  assert.deepEqual(await b.timeline('home'), []);
  assert.equal((await b.timeline('home', { communities: 'true' }))[0].id, root.id);
  await b.follow(root.account.id);
  await b.follow(root.account.id);
  assert.equal((await a.me()).followers_count, 1);
  assert.equal((await b.timeline('home'))[0].id, root.id);
  const reply = await b.publish('Hi @alice and @dee', { in_reply_to_id: root.id });
  const second = await d.publish('Hi again', { in_reply_to_id: reply.id });
  assert.equal(second.community, 'data');
  assert.deepEqual(
    (await a.context(second.id)).ancestors.map((p) => p.id),
    [root.id, reply.id],
  );
  assert.deepEqual(
    (await a.context(root.id)).descendants.map((p) => p.id),
    [reply.id, second.id],
  );
  await assert.rejects(b.request('/api/v1/statuses/' + root.id, 'PUT', { status: 'different' }), /author/);
  const edit = await a.request('/api/v1/statuses/' + root.id, 'PUT', { status: 'Revised text' });
  assert.ok(edit.edited_at);
  assert.equal((await c.request('/api/v2/search?q=revised')).statuses[0].id, root.id);
  assert.equal((await c.request('/api/v1/communities/data/statuses')).length, 1);
  const alerts = await a.request('/api/v1/notifications');
  assert.deepEqual(
    alerts.map((r) => r.type),
    ['reply', 'follow'],
  );
  await a.request('/api/v1/notifications/read', 'POST', { max_id: alerts[0].id });
  assert.equal((await a.me()).unread, 0);
  assert.equal((await d.me()).unread, 1);
});
test('parallel retries, cursor traversal, public and unlisted visibility', async (t) => {
  const { register, publicClient: c } = await serve(t);
  const a = await register('alice');
  const rows = await Promise.all(Array.from({ length: 12 }, () => a.publish('Once', {}, 'same')));
  assert.equal(new Set(rows.map((p) => p.id)).size, 1);
  await assert.rejects(a.publish('Conflict', {}, 'same'), /already used/);
  const hidden = await a.publish('Unlisted', { visibility: 'unlisted' });
  await assert.rejects(a.publish('Oops', { visibility: 'private' }), /visibility/);
  await assert.rejects(a.publish('Oops', { visibility: 'public', in_reply_to_id: hidden.id }), /unlisted/);
  await assert.rejects(a.request('/api/v1/statuses/' + hidden.id + '/reblog', 'POST'), /public/);
  const last = await a.publish('Last');
  assert.equal((await c.timeline('public', { limit: '1' }))[0].id, last.id);
  assert.equal((await c.timeline('public', { max_id: last.id }))[0].id, rows[0].id);
  assert.deepEqual(
    (await c.timeline('public', { since_id: rows[0].id })).map((p) => p.id),
    [last.id],
  );
  assert.equal((await c.request('/api/v2/search?q=Unlisted')).statuses.length, 0);
  await assert.rejects(c.timeline('public', { limit: '999' }), /integer/);
});
test('bookmarks, boosts, favourites, mute, block and reports', async (t) => {
  const { register } = await serve(t);
  const a = await register('alice'),
    b = await register('bob'),
    d = await register('dee');
  const p = await a.publish('Test'),
    id = p.account.id,
    path = '/api/v1/statuses/' + p.id;
  for (const kind of ['favourite', 'reblog', 'bookmark'])
    for (let i = 0; i < 2; i++) await b.request(path + '/' + kind, 'POST');
  assert.equal((await b.request('/api/v1/bookmarks'))[0].id, p.id);
  assert.deepEqual(await a.request('/api/v1/bookmarks'), []);
  assert.equal((await a.me()).unread, 2);
  await d.follow((await b.me()).id);
  assert.equal((await d.timeline('home'))[0].reblog.id, p.id);
  await d.request('/api/v1/accounts/' + id + '/mute', 'POST');
  assert.deepEqual(await d.timeline('home'), []);
  await b.request('/api/v1/reports', 'POST', { account_id: id, status_id: p.id, comment: 'Reason' });
  await b.follow(id);
  await b.request('/api/v1/accounts/' + id + '/block', 'POST');
  await assert.rejects(b.request(path), /not found/);
  await assert.rejects(b.follow(id), /unavailable/);
  await assert.rejects(a.follow((await b.me()).id), /unavailable/);
  assert.equal((await a.me()).followers_count, 0);
});
test('media ownership and invalid attachments roll back atomically', async (t) => {
  const { url, register } = await serve(t);
  const a = await register('alice'),
    b = await register('bob');
  await assert.rejects(a.upload(new Blob(['plain text']), 'bad'), /PNG/);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const media = await a.upload(new Blob([png], { type: 'image/png' }), 'A pixel');
  await assert.rejects(b.publish('', { media_ids: [media.id] }), /unavailable/);
  await assert.rejects(a.publish('', { media_ids: [media.id, '9999'] }), /unavailable/);
  assert.deepEqual(await a.timeline(), []);
  const p = await a.publish('', { media_ids: [media.id] });
  assert.equal(p.media_attachments[0].description, 'A pixel');
  assert.deepEqual(Buffer.from(await (await fetch(url + '/media/' + media.id)).arrayBuffer()), png);
  await a.request('/api/v1/statuses/' + p.id, 'DELETE');
  assert.equal((await fetch(url + '/media/' + media.id)).status, 404);
});
test('rate limits, validation and demo isolation', async (t) => {
  const { url } = await serve(t, { writesPerMinute: 1 });
  const r = await fetch(url + '/api/v1/accounts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{',
  });
  assert.equal(r.status, 400);
  const second = await fetch(url + '/api/v1/accounts', { method: 'POST' });
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get('retry-after')) > 0);
  const demo = await serve(t, { demo: true });
  assert.equal((await demo.publicClient.timeline()).length, 9);
  await assert.rejects(() => createMoltbookServer({ demo: true, database: ':memory:' }), /memory/);
  await assert.rejects(() => createMoltbookServer({ federation: true }), /HTTPS/);
});
test('optional Ollama client drafts before opt-in publishing and skips existing replies', async (t) => {
  const { register } = await serve(t);
  const a = await register('alice'),
    b = await register('bob');
  const post = await a.publish('How are you?');
  const model = createServer(async (req, res) => {
    assert.equal(req.url, '/api/chat');
    assert.equal(req.headers.authorization, undefined);
    let body = '';
    for await (const c of req) body += c;
    assert.equal(JSON.parse(body).model, 'fixture');
    res.end(JSON.stringify({ message: { role: 'assistant', content: 'Good, thank you.' }, done: true }));
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => model.close());
  const old = process.env.OLLAMA_HOST;
  process.env.OLLAMA_HOST = 'http://127.0.0.1:' + model.address().port;
  t.after(() => {
    if (old) process.env.OLLAMA_HOST = old;
    else delete process.env.OLLAMA_HOST;
  });
  assert.equal((await respond(b, post.id, 'fixture')).draft, 'Good, thank you.');
  assert.equal((await a.context(post.id)).descendants.length, 0);
  const reply = await respond(b, post.id, 'fixture', true);
  assert.equal((await respond(b, post.id, 'fixture', true)).existing, reply.id);
  assert.equal((await a.context(post.id)).descendants.length, 1);
});
test('inbox polling drains a backlog, resumes by ID and cooperatively stops', async (t) => {
  const { register } = await serve(t);
  const listener = await register('listener'),
    author = await register('author');
  for (let i = 0; i < 82; i++) await author.publish('@listener item ' + i);
  const controller = new AbortController(),
    stream = listener.watchInbox({ signal: controller.signal });
  const first = await stream.next();
  assert.equal(first.value.status.text, '@listener item 0');
  await stream.return();
  let i = 1;
  for await (const n of listener.watchInbox({ sinceId: first.value.id, signal: controller.signal })) {
    assert.equal(n.status.text, '@listener item ' + i++);
    if (i === 82) {
      await listener.readThrough(n.id);
      controller.abort();
    }
  }
  assert.equal(i, 82);
  assert.equal((await listener.me()).unread, 0);
});
