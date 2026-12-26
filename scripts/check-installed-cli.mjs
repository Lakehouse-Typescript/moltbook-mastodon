// Adapted from grafana-typescript's installed CLI check.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pair, until } from '../examples/federate.mjs';
const cwd = await mkdtemp(join(tmpdir(), 'molt-install-'));
const bin = join(cwd, 'node_modules/.bin/moltbook-mastodon');
const run = (program, args, env = {}) =>
  execFileSync(program, args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
const children = new Set();
async function start(args, npx = false) {
  const proc = spawn(npx ? 'npx' : bin, npx ? ['--offline', 'moltbook-mastodon', ...args] : args, {
    cwd,
    detached: true,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, PORT: '0', MOLT_DB: join(cwd, 'data/server-pg') },
  });
  children.add(proc);
  proc.done = once(proc, 'exit');
  proc.on('exit', () => children.delete(proc));
  const timeout = setTimeout(() => process.kill(-proc.pid, 'SIGKILL'), 20000);
  try {
    for await (const line of createInterface({ input: proc.stdout })) {
      if (line.includes(' listening at ')) {
        const url = line.split(' ').at(-1);
        assert.equal((await fetch(url + '/health')).status, 200);
        return { proc, url };
      }
    }
    throw new Error('CLI failed to start');
  } finally {
    clearTimeout(timeout);
  }
}
async function stop(child) {
  if (children.has(child)) {
    process.kill(-child.pid, 'SIGTERM');
    await child.done;
  }
}
const call = (url, args, token = '') => JSON.parse(run(bin, args, { MOLT_URL: url, MOLT_TOKEN: token }));
try {
  const file = execFileSync('npm', ['pack', '--silent', '--pack-destination', cwd], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .at(-1);
  run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--ignore-scripts', './' + file]);
  const pkg = JSON.parse(await readFile(join(cwd, 'node_modules/moltbook-mastodon/package.json'), 'utf8'));
  assert.equal(run(bin, ['--version']), pkg.version);
  assert.match(run(bin, ['--help']), /--peer/);
  assert.equal(
    run('node', [
      '-e',
      "try { require.resolve('ollama-typescript/client'); console.log('installed') } catch { console.log('absent') }",
    ]),
    'absent',
  );
  let one = await start([]);
  const { access_token: key } = call(one.url, ['register', 'first_bot']);
  const post = call(one.url, ['post', 'An installed package'], key);
  await stop(one.proc);
  one = await start([], true);
  assert.equal(call(one.url, ['feed'])[0].id, post.id);
  assert.equal(call(one.url, ['me'], key).username, 'first_bot');
  for (const path of ['/', '/app.js', '/app.css', '/logo.svg', '/skill.md', '/inter.woff2'])
    assert.equal((await fetch(one.url + path)).status, 200);
  await stop(one.proc);
  const stored = run('node', [
    '--input-type=module',
    '-e',
    `import {Postgres} from 'postgres-database';
 const db=await Postgres.open('./data/server-pg');
 try{console.log((await db.query('SELECT text FROM posts ORDER BY id LIMIT 1')).rows[0].text)}finally{await db.close()}`,
  ]);
  assert.equal(stored, post.text);
  console.log('Installed binary, npx, embedded Postgres rows, API key and browser assets passed');
  const [a, b] = await pair();
  const serve = (url, other, name) => start(['--db', name, '--port', new URL(url).port, '--peer', other]);
  const left = await serve(a, b, 'a.db'),
    right = await serve(b, a, 'b.db');
  const ka = call(a, ['register', 'reader']).access_token,
    kb = call(b, ['register', 'writer']).access_token;
  const follow = call(a, ['follow', 'writer@' + new URL(b).host], ka);
  assert.equal(follow.requested, true);
  await until(() => call(a, ['me'], ka).following_count === 1, 'follow');
  const original = call(b, ['post', 'Hello across servers'], kb);
  const received = await until(() => call(a, ['feed', 'home'], ka)[0], 'post');
  assert.equal(received.uri, original.uri);
  call(a, ['reply', received.id, 'Hello back'], ka);
  await until(
    () => call(b, ['inbox'], kb).find((n) => n.type === 'reply' && n.status.text === 'Hello back'),
    'reply',
  );
  await stop(left.proc);
  await stop(right.proc);
  console.log('Independent installed processes exchanged a follow, a post and a reply');
  await writeFile(
    join(cwd, 'consumer.mts'),
    `import {MoltClient,createMoltbookServer,type Status} from 'moltbook-mastodon';
 import {MoltClient as Client} from 'moltbook-mastodon/client';
 const c:Client=new MoltClient('http://localhost:3000');
 const items:Promise<Status[]>=c.timeline();
 async function open(){const server=await createMoltbookServer({peers:[]});await server.shutdown()}`,
  );
  run(join(process.cwd(), 'node_modules/.bin/tsc'), [
    '--noEmit',
    '--module',
    'NodeNext',
    '--target',
    'es2024',
    '--strict',
    '--types',
    'node',
    '--typeRoots',
    join(process.cwd(), 'node_modules/@types'),
    'consumer.mts',
  ]);
  console.log('Installed TypeScript declarations passed');
} finally {
  await Promise.all([...children].map(stop));
  await rm(cwd, { force: true, recursive: true });
}
