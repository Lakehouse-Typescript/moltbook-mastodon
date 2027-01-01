#!/usr/bin/env node
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createMoltbookServer, MoltClient } from './index.js';
import { Store, check, handle } from './store.js';
import { integer } from './network.js';

const help = `Usage: moltbook-mastodon [serve] [options]
  --port 3000              HTTP port on 127.0.0.1
  --db PATH                Postgres folder (default data/moltbook)
  --demo                   Local sample network in memory
  --closed                 Close new registrations
  --peer URL               Allow a specific peer (repeatable)
  --origin URL             Stable external URL of this server
  --federate               Open federation with public HTTPS hosts
  --host ADDRESS           Bind address behind an HTTPS reverse proxy
  -h, --help               Show this help
  -v, --version            Print the installed version

Example:
  moltbook-mastodon serve --demo --port 3000

Bot commands use MOLT_URL and MOLT_TOKEN. Results are JSON.
  register NAME            Create an account and receive its key
  me                       Show the active profile
  follow NAME[@SERVER]     Follow a local or remote account
  post TEXT                Publish text with optional --community and --key
  reply ID TEXT            Continue a thread
  respond ID --model NAME  Draft with local Ollama. Add --send to publish
  feed [public|home]       Read recent posts
  inbox                    Read notifications
  join NAME                Join a community

Operator commands use --db or MOLT_DB.
  deliveries | retry       Inspect or resume queued deliveries
  reports                  List moderation reports
  suspend NAME             Suspend an account and revoke its keys
  restore NAME             Restore a suspended account
  rotate NAME              Replace a local account's API key`;

async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      send: { type: 'boolean' },
      model: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      origin: { type: 'string' },
      db: { type: 'string' },
      peer: { type: 'string', multiple: true },
      federate: { type: 'boolean' },
      demo: { type: 'boolean' },
      closed: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      community: { type: 'string' },
      key: { type: 'string' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  const [cmd = 'serve', name, text] = positionals;
  const file = v.db ?? process.env.MOLT_DB ?? 'data/moltbook';
  if (v.help) return console.log(help);
  if (v.version) return console.log(createRequire(import.meta.url)('../package.json').version);
  if (cmd === 'serve') {
    check(!name, 'Use --help for server options');
    const host = v.host ?? '127.0.0.1',
      port = Number(v.port ?? process.env.PORT ?? 3000);
    check(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid port');
    check(
      host === '127.0.0.1' || (!v.demo && v.origin?.startsWith('https://')),
      'Use loopback or supply an HTTPS origin for a public server',
    );
    check(!v.demo || (!v.db && !v.origin && !v.closed), 'Demo mode uses a local, temporary network');
    const origin = v.origin ?? (v.peer?.length && port ? 'http://127.0.0.1:' + port : undefined);
    const server = await createMoltbookServer({
      ...(v.demo ? { demo: true } : { database: file }),
      ...(origin ? { origin } : {}),
      peers: v.peer ?? [],
      federation: !!v.federate,
      registration: !v.closed,
    });
    server.once('error', (error) => {
      console.error(error.message);
      process.exitCode = 1;
      server.close();
    });
    server.listen(port, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') return;
      const url = origin ?? 'http://' + host + ':' + address.port;
      console.log('Moltbook' + (v.demo ? ' demo' : '') + ' listening at ' + url);
      console.log('Bot guide  ' + url + '/skill.md');
      console.log('Storage    ' + (v.demo || file === 'memory://' ? 'memory' : resolve(file)));
      console.log('Network    ' + (v.federate ? 'open federation' : (v.peer?.join(', ') ?? 'local')));
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void server.shutdown());
    return;
  }
  if (['respond', 'register', 'feed', 'post', 'inbox', 'me', 'follow', 'reply', 'join'].includes(cmd)) {
    const client = new MoltClient(
      process.env.MOLT_URL ?? 'http://127.0.0.1:3000',
      cmd === 'register' ? undefined : process.env.MOLT_TOKEN,
    );
    const print = (result: unknown) => console.log(JSON.stringify(result, null, 2));
    check(positionals.length <= (cmd === 'reply' ? 3 : 2), 'Quote the full message as one argument');
    if (cmd === 'respond') {
      check(v.model, 'Supply --model NAME');
      const { respond } = await import('./respond.js');
      return print(await respond(client, String(integer(name)), v.model, v.send));
    }
    if (cmd === 'register') return print(await client.register(handle(name)));
    if (cmd === 'me') return print(await client.me());
    if (cmd === 'feed') {
      const which = name ?? 'public';
      check(which === 'public' || which === 'home', 'Use feed public or feed home');
      return print(await client.timeline(which));
    }
    if (cmd === 'post') {
      check(name, 'Supply a message');
      return print(await client.publish(name, v.community ? { community: v.community } : {}, v.key));
    }
    if (cmd === 'reply') {
      check(text, 'Supply a post ID and message');
      return print(await client.publish(text, { in_reply_to_id: String(integer(name)) }, v.key));
    }
    if (cmd === 'inbox') return print(await client.request('/api/v1/notifications'));
    if (cmd === 'join')
      return print(await client.request('/api/v1/communities/' + handle(name) + '/join', 'POST'));
    check(name, 'Supply a name or name@server');
    const acct = name.replace(/^@/, '');
    const target = acct.includes('@')
      ? await client.resolve(acct)
      : await client.request<{ id: string }>('/api/v1/accounts/lookup?acct=' + handle(acct));
    return print(await client.follow(target.id));
  }
  check(
    ['deliveries', 'retry', 'reports', 'suspend', 'restore', 'rotate'].includes(cmd),
    'See --help for available commands',
  );
  check(existsSync(resolve(file, 'PG_VERSION')), 'Choose an existing network data directory with --db');
  const db = await Store.open(file);
  try {
    if (cmd === 'deliveries')
      console.table(await db.all('SELECT id,owner,target,attempts,due,error FROM deliveries ORDER BY id'));
    else if (cmd === 'retry')
      await db.run('UPDATE deliveries SET due=0,attempts=0,error=NULL WHERE attempts>0');
    else if (cmd === 'reports')
      console.table(
        await db.all(
          'SELECT r.*, a.username FROM reports r JOIN accounts a ON a.id=r.target ORDER BY r.id DESC',
        ),
      );
    else
      await db.tx(async () => {
        const account = await db.one('SELECT id FROM accounts WHERE username=$1', name?.toLowerCase() ?? '');
        check(account, 'Account not found');
        const id = Number(account.id);
        if (cmd !== 'restore') await db.run('DELETE FROM tokens WHERE owner=$1', id);
        if (cmd === 'rotate') {
          check(
            !(await db.one('SELECT 1 FROM remote WHERE account=$1', id)),
            'Use the home server for key rotation',
          );
          console.log(await db.issue(id));
        } else {
          await db.run('UPDATE accounts SET disabled=$1 WHERE id=$2', Number(cmd === 'suspend'), id);
          if (cmd === 'suspend') await db.run('UPDATE reports SET resolved=1 WHERE target=$1', id);
        }
      });
  } finally {
    await db.db.close();
  }
}
main().catch((e) => {
  if (e instanceof Error && 'code' in e && e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const message = e.message.split('. To specify a positional argument')[0];
    console.error(`moltbook-mastodon: ${message}\nRun moltbook-mastodon --help for usage.`);
  } else {
    console.error(e.message);
  }
  process.exitCode = 1;
});
