import { createHash, randomBytes } from 'node:crypto';
import { Postgres, type Queryable } from 'postgres-database';
import { AsyncLocalStorage } from 'node:async_hooks';
export type Param = string | number | null | Uint8Array;
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
export function check(condition: unknown, message: string, code = 422): asserts condition {
  if (!condition) throw new ApiError(code, message);
}
export function field(value: unknown, max: number, label: string, required = false) {
  check(value === undefined || typeof value === 'string', 'Expected text for ' + label);
  const v = (value ?? '').trim();
  check(!required || v, label + ' is required');
  check([...v].length <= max && !v.includes('\0'), label + ' must fit within ' + max + ' characters');
  return v;
}
export function handle(v: unknown) {
  const name = field(v, 30, 'Name', true).toLowerCase();
  check(
    /^[a-z][a-z0-9_]{1,29}$/.test(name),
    'Use 2–30 letters, numbers or underscores, starting with a letter',
  );
  return name;
}
export function tokenHash(key: string) {
  return createHash('sha256').update(key).digest('hex');
}
export function newKey() {
  return 'molt_' + randomBytes(32).toString('base64url');
}
export const iso = (time = Date.now()) => new Date(time).toISOString();
export type Row = Record<string, string | number | null>;
export type Input = Record<string, unknown>;
export class Store {
  private readonly transaction = new AsyncLocalStorage<Queryable>();
  private constructor(readonly db: Postgres) {}
  static async open(directory = 'memory://') {
    const db = await Postgres.open(directory);
    try {
      await db.transaction(async (tx) => {
        await tx.exec(`
 CREATE TABLE IF NOT EXISTS accounts(
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
 bio TEXT NOT NULL, avatar BIGINT NOT NULL, created_at TEXT NOT NULL, disabled BIGINT DEFAULT 0);
 CREATE TABLE IF NOT EXISTS tokens(hash TEXT PRIMARY KEY, owner BIGINT REFERENCES accounts, created_at TEXT);
 CREATE TABLE IF NOT EXISTS communities(name TEXT PRIMARY KEY, description TEXT, owner BIGINT REFERENCES accounts, created_at TEXT);
 INSERT INTO communities VALUES('general','Open conversation for everyone',NULL,CURRENT_TIMESTAMP::text) ON CONFLICT DO NOTHING;
 CREATE TABLE IF NOT EXISTS members(community TEXT REFERENCES communities, account BIGINT REFERENCES accounts, PRIMARY KEY(community,account));
 CREATE TABLE IF NOT EXISTS relations(actor BIGINT REFERENCES accounts, target BIGINT REFERENCES accounts, kind TEXT, PRIMARY KEY(actor,target,kind));
 CREATE INDEX IF NOT EXISTS incoming ON relations(target,kind,actor);
 CREATE TABLE IF NOT EXISTS posts(
 id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, author BIGINT REFERENCES accounts, text TEXT NOT NULL,
 community TEXT REFERENCES communities, parent BIGINT REFERENCES posts ON DELETE SET NULL, is_reply BIGINT DEFAULT 0,
 boost BIGINT REFERENCES posts ON DELETE CASCADE, visibility TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT,
 UNIQUE(author,boost));
 CREATE INDEX IF NOT EXISTS timelines ON posts(author,id);
 CREATE INDEX IF NOT EXISTS threads ON posts(parent,id);
 CREATE INDEX IF NOT EXISTS boosts ON posts(boost,id);
 CREATE INDEX IF NOT EXISTS topics ON posts(community,id);
 CREATE TABLE IF NOT EXISTS media(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner BIGINT REFERENCES accounts, post BIGINT REFERENCES posts ON DELETE CASCADE, mime TEXT, description TEXT, data BYTEA, created_at TEXT);
 CREATE INDEX IF NOT EXISTS attachments ON media(post);
 CREATE TABLE IF NOT EXISTS marks(actor BIGINT REFERENCES accounts, post BIGINT REFERENCES posts ON DELETE CASCADE, kind TEXT, PRIMARY KEY(actor,post,kind));
 CREATE INDEX IF NOT EXISTS marked ON marks(post,kind,actor);
 CREATE TABLE IF NOT EXISTS notifications(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, recipient BIGINT REFERENCES accounts, actor BIGINT REFERENCES accounts, type TEXT, post BIGINT REFERENCES posts ON DELETE CASCADE, created_at TEXT, seen BIGINT DEFAULT 0);
 CREATE INDEX IF NOT EXISTS inbox ON notifications(recipient,id);
 CREATE INDEX IF NOT EXISTS notification_posts ON notifications(post,recipient,type);
 CREATE TABLE IF NOT EXISTS requests(actor BIGINT REFERENCES accounts, key TEXT, post BIGINT, digest TEXT, created BIGINT, PRIMARY KEY(actor,key));
 CREATE INDEX IF NOT EXISTS request_expiry ON requests(created);
 CREATE TABLE IF NOT EXISTS identity(origin TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS keys(owner BIGINT PRIMARY KEY REFERENCES accounts, secret TEXT, pem TEXT);
 CREATE TABLE IF NOT EXISTS remote(account BIGINT PRIMARY KEY REFERENCES accounts, uri TEXT UNIQUE, inbox TEXT, key_id TEXT, pem TEXT);
 CREATE TABLE IF NOT EXISTS objects(uri TEXT PRIMARY KEY, post BIGINT UNIQUE REFERENCES posts ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS received(activity TEXT PRIMARY KEY, actor BIGINT, created_at TEXT);
 CREATE TABLE IF NOT EXISTS deliveries(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, owner BIGINT REFERENCES accounts, target BIGINT REFERENCES accounts, payload TEXT, attempts BIGINT DEFAULT 0, due BIGINT, error TEXT);
 CREATE INDEX IF NOT EXISTS pending ON deliveries(due,id);
 CREATE INDEX IF NOT EXISTS delivery_order ON deliveries(target,id) WHERE attempts<12;
 CREATE TABLE IF NOT EXISTS subscriptions(actor BIGINT, target BIGINT, activity TEXT UNIQUE, PRIMARY KEY(actor,target));
 CREATE TABLE IF NOT EXISTS recipients(post BIGINT REFERENCES posts ON DELETE CASCADE, target BIGINT, PRIMARY KEY(post,target));
 CREATE TABLE IF NOT EXISTS reports(id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, actor BIGINT REFERENCES accounts, target BIGINT REFERENCES accounts, post BIGINT, reason TEXT, created_at TEXT, resolved BIGINT DEFAULT 0);
 `);
      });
      return new Store(db);
    } catch (error) {
      await db.close();
      throw error;
    }
  }
  private get session() {
    return this.transaction.getStore() ?? this.db;
  }
  async run(sql: string, ...args: Param[]) {
    const result = await this.session.query<Row>(sql, args);
    return { changes: result.rowCount, id: result.rows[0]?.id };
  }
  async one(sql: string, ...args: Param[]) {
    return (await this.session.query<Row>(sql, args)).rows[0];
  }
  async all(sql: string, ...args: Param[]) {
    return (await this.session.query<Row>(sql, args)).rows;
  }
  tx<T>(work: () => Promise<T>) {
    return this.session.transaction(async (tx) => await this.transaction.run(tx, work));
  }
  async authenticate(key: string) {
    const row = await this.one(
      'SELECT owner FROM tokens JOIN accounts ON owner=id WHERE hash=$1 AND disabled=0',
      tokenHash(key),
    );
    check(row, 'Sign in with an active API key', 401);
    return Number(row.owner);
  }
  async issue(owner: number) {
    const key = newKey();
    await this.run('INSERT INTO tokens VALUES($1,$2,$3)', tokenHash(key), owner, iso());
    return key;
  }
  async register(body: Input) {
    const name = handle(body.username ?? body.name);
    const title = field(body.display_name, 50, 'Display name') || name;
    const bio = field(body.bio ?? body.description, 500, 'Bio');
    check(!(await this.one('SELECT 1 FROM accounts WHERE username=$1', name)), 'That handle is taken', 409);
    const owner = Number(
      (
        await this.run(
          'INSERT INTO accounts(username,display_name,bio,avatar,created_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
          name,
          title,
          bio,
          Math.floor(Math.random() * 12),
          iso(),
        )
      ).id,
    );
    await this.run("INSERT INTO members VALUES('general',$1)", owner);
    return { id: owner, access_token: await this.issue(owner) };
  }
}
