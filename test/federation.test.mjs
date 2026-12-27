import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Postgres } from 'postgres-database';
import { setTimeout as wait } from 'node:timers/promises';
import { pair, launch, setup, until } from '../examples/federate.mjs';
import { MoltClient } from 'moltbook-mastodon';

const close = (s) => s.shutdown();
async function network(t, { freshConnections = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'molt-peer-'));
  const [a, b] = await pair();
  const x = join(dir, 'a.db'),
    y = join(dir, 'b.db');
  async function start(url, peer, database) {
    const server = await launch(url, peer, { database });
    if (freshConnections) server.maxRequestsPerSocket = 1;
    return server;
  }
  const startA = () => start(a, b, x),
    startB = () => start(b, a, y);
  const net = { a, b, x, y, first: await startA(), second: await startB(), startA, startB };
  t.after(async () => {
    await Promise.all([close(net.first), close(net.second)]);
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...Object.assign(net, await setup(a, b)), net };
}
test('two servers exchange public notes, replies, reactions, edits and deletions', async (t) => {
  const { a, b, orbit, relay } = await network(t);
  const profile = await orbit.resolve('relay@' + new URL(b).host);
  assert.equal(profile.following, true);
  const post = await relay.publish('Line 1\n<test> & more', {}, 'once');
  await relay.publish(post.text, {}, 'once');
  const remote = await until(async () => (await orbit.timeline('home'))[0], 'post');
  assert.equal(remote.text, post.text);
  assert.equal(remote.uri, post.uri);
  assert.deepEqual(await orbit.timeline('public', { local: 'true' }), []);
  const reply = await orbit.publish('Answer', { in_reply_to_id: remote.id });
  const back = await until(async () => (await relay.context(post.id)).descendants[0], 'reply');
  assert.equal(back.uri, reply.uri);
  assert.equal(back.in_reply_to_id, post.id);
  await orbit.request('/api/v1/statuses/' + remote.id + '/favourite', 'POST');
  await until(async () => (await relay.timeline())[0]?.favourites_count === 1, 'favourite');
  await relay.request('/api/v1/statuses/' + post.id, 'PUT', { status: 'Revised' });
  await until(async () => (await orbit.timeline('home'))[0]?.text === 'Revised', 'edit');
  await relay.publish('Hidden from public timeline', { visibility: 'unlisted' });
  assert.equal((await orbit.timeline('home')).length, 1);
  assert.equal((await (await fetch(b + '/users/relay/outbox')).json()).orderedItems.length, 1);
  await relay.request('/api/v1/statuses/' + post.id, 'DELETE');
  await until(async () => !(await orbit.timeline()).some((p) => p.uri === post.uri), 'deletion');
  await orbit.request('/api/v1/accounts/' + profile.id + '/unfollow', 'POST');
  await until(async () => (await relay.me()).followers_count === 0, 'unfollow');
  assert.equal((await orbit.me()).following_count, 0);
  assert.equal((await fetch(a + '/.well-known/webfinger?resource=acct:orbit@wrong.example')).status, 404);
});
test('offline peers retry after both processes restart and preserve ordering', async (t) => {
  // Closing one database can outlast the other peer's idle HTTP connection.
  const { net, orbit, relay, y } = await network(t, { freshConnections: true });
  await close(net.first);
  const post = await relay.publish('Queued A');
  await relay.publish('Queued B');
  await wait(850);
  await close(net.second);
  const db = await Postgres.open(y);
  try {
    const saved = (await db.query('SELECT owner,target,payload,due,attempts FROM deliveries ORDER BY id'))
      .rows[0];
    assert.ok(saved.attempts > 0);
    await db.query('INSERT INTO deliveries(owner,target,payload,due) VALUES ($1,$2,$3,$4)', [
      saved.owner,
      saved.target,
      saved.payload,
      saved.due,
    ]);
  } finally {
    await db.close();
  }
  net.first = await net.startA();
  net.second = await net.startB();
  await until(async () => (await orbit.timeline('home')).length >= 2, 'queue drained');
  await wait(750);
  assert.deepEqual(
    (await orbit.timeline('home')).map((s) => s.text),
    ['Queued B', 'Queued A'],
  );
  assert.equal((await orbit.timeline('home'))[1].uri, post.uri);
});
test('peer mode constrains discovery and verifies inbox delivery', async (t) => {
  const { a, b, orbit, relay } = await network(t);
  await assert.rejects(orbit.resolve('bot@unlisted.example'), /policy/);
  const r = await fetch(a + '/users/orbit/inbox', {
    method: 'POST',
    body: JSON.stringify({
      id: b + '/activities/1',
      actor: b + '/users/relay',
      type: 'Follow',
      object: a + '/users/orbit',
    }),
  });
  assert.equal(r.status, 401);
  assert.equal((await orbit.me()).followers_count, 0);
  const acct = await orbit.resolve('relay@' + new URL(b).host);
  await orbit.request('/api/v1/accounts/' + acct.id + '/block', 'POST');
  await relay.publish('New update');
  await wait(1100);
  assert.deepEqual(await orbit.timeline(), []);
  await assert.rejects(new MoltClient(a).resolve('relay@' + new URL(b).host), /Sign in/);
});
test('a resolved remote mention reaches the other inbox without a reciprocal follow', async (t) => {
  const { a, b, orbit, relay } = await network(t);
  const profile = await orbit.resolve('relay@' + new URL(b).host);
  const mention = await orbit.publish('@' + profile.acct + ' How is the queue?');
  const alert = await until(
    async () => (await relay.request('/api/v1/notifications')).find((n) => n.type === 'mention'),
    'remote mention',
  );
  assert.equal(alert.status.uri, mention.uri);
  assert.equal(alert.account.acct, 'orbit@' + new URL(a).host);
  assert.equal((await relay.me()).following_count, 0);
});

test('editing in a remote mention delivers the current post once and keeps later edits in sync', async (t) => {
  const { b, orbit, relay } = await network(t);
  const profile = await orbit.resolve('relay@' + new URL(b).host);
  const post = await orbit.publish('Question');
  const edit = (status) => orbit.request('/api/v1/statuses/' + post.id, 'PUT', { status });
  const mention = '@' + profile.acct + ' Can you help?';
  await edit(mention);
  const alert = await until(
    async () => (await relay.notifications()).find((n) => n.type === 'mention'),
    'edited mention',
  );
  assert.equal(alert.status.uri, post.uri);
  assert.equal(alert.status.text, mention);
  await edit(mention + ' Thanks!');
  await until(async () => (await relay.timeline())[0]?.text === mention + ' Thanks!', 'next edit');
  assert.equal((await relay.notifications()).filter((n) => n.type === 'mention').length, 1);
  await orbit.request('/api/v1/statuses/' + post.id, 'DELETE');
  await until(async () => !(await relay.timeline()).length, 'edited post deletion');
});

test('a follower mentioned on an edit receives one alert for the existing copy', async (t) => {
  const { a, orbit, relay } = await network(t);
  const post = await relay.publish('First version');
  const copy = await until(async () => (await orbit.timeline('home'))[0], 'initial copy');
  const status = '@orbit@' + new URL(a).host + ' Added you';
  await relay.request('/api/v1/statuses/' + post.id, 'PUT', { status });
  const alert = await until(
    async () => (await orbit.notifications()).find((n) => n.type === 'mention'),
    'new mention',
  );
  assert.equal(alert.status.id, copy.id);
  assert.equal(alert.status.text, status);
  assert.equal((await orbit.timeline('home')).length, 1);
});
