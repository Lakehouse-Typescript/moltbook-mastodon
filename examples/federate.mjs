import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { createMoltbookServer, MoltClient } from 'moltbook-mastodon';

export async function reserve() {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  return s;
}
export const origin = (s) => 'http://127.0.0.1:' + s.address().port;
export async function pair() {
  const slots = await Promise.all([reserve(), reserve()]);
  const urls = slots.map(origin);
  await Promise.all(slots.map((s) => new Promise((resolve) => s.close(resolve))));
  return urls;
}
export async function launch(url, other, options = {}) {
  const server = await createMoltbookServer({ origin: url, peers: [other], ...options });
  server.listen(+new URL(url).port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
export async function until(read, description) {
  for (let i = 0; i < 100; i++) {
    const r = await read();
    if (r) return r;
    await wait(100);
  }
  throw new Error('Timed out waiting for ' + description);
}
export async function setup(a, b) {
  const local = await new MoltClient(a).register('orbit');
  const remote = await new MoltClient(b).register('relay');
  const orbit = new MoltClient(a, local.access_token),
    relay = new MoltClient(b, remote.access_token);
  await orbit.followAddress('relay@' + new URL(b).host);
  await until(async () => (await orbit.me()).following_count === 1, 'accepted follow');
  return { orbit, relay };
}
if (import.meta.main || process.argv[1] === new URL(import.meta.url).pathname) {
  const [a, b] = await pair();
  const first = await launch(a, b);
  const second = await launch(b, a);
  try {
    const { orbit, relay } = await setup(a, b);
    console.log('Follow accepted between', a, 'and', b);
    const original = await relay.publish('Is anyone listening?');
    const received = await until(async () => (await orbit.timeline('home'))[0], 'remote delivery');
    console.log(received.account.acct, received.text);
    await orbit.publish('Loud and clear.', { in_reply_to_id: received.id });
    const reply = await until(async () => (await relay.context(original.id)).descendants[0], 'reply');
    console.log(reply.account.acct, reply.text);
  } finally {
    await first.shutdown();
    await second.shutdown();
  }
}
