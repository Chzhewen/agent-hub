/**
 * SQLite 封装（Node 24 内置的 node:sqlite，不需要安装数据库）。
 * 数据访问统一走这里，SQL 语句集中出现，方便以后换 PostgreSQL。
 */
import { mkdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { dirname } from 'node:path';

export type SqlRow = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  capability_version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  dsh_imported_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ssh_hosts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  secret_id TEXT,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, alias)
);

CREATE TABLE IF NOT EXISTS db_connections (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  secret_id TEXT,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, name)
);

CREATE TABLE IF NOT EXISTS db_schemas (
  connection_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  collected_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS annotations (
  connection_id TEXT NOT NULL,
  schema_name TEXT NOT NULL,
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (connection_id, schema_name, table_name, column_name)
);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  files TEXT,
  UNIQUE (account_id, name)
);

CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  format TEXT NOT NULL,
  content TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (account_id, name)
);

CREATE TABLE IF NOT EXISTS account_totp (
  account_id TEXT PRIMARY KEY,
  secret_id TEXT NOT NULL,
  recovery_hash TEXT NOT NULL,
  pending_session TEXT,
  expires_at INTEGER,
  last_counter INTEGER
);
CREATE TABLE IF NOT EXISTS account_host_keys (
  account_id TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  PRIMARY KEY(account_id,host,port)
);
CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS security_events (
  seq INTEGER PRIMARY KEY,
  account_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS security_events_owner ON security_events(account_id,seq);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  sync_key_hash TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  auto_sync INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_sync_at INTEGER,
  last_version INTEGER,
  last_heartbeat_at INTEGER,
  revoked_at INTEGER
);
`;

export class Db {
  private readonly sqlite: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.sqlite = new DatabaseSync(file);
    this.sqlite.exec('PRAGMA journal_mode = WAL');
    this.sqlite.exec('PRAGMA foreign_keys = ON');
  }

  migrate(): void {
    this.sqlite.exec(SCHEMA);
    // 后来加的列：建表语句对已经存在的表不起作用，按需补上
    for (const [table, column, definition] of [
      ['skills', 'files', 'TEXT'],
      ['devices', 'last_heartbeat_at', 'INTEGER'],
      ['devices', 'ssh_ids', 'TEXT'],
      ['devices', 'db_ids', 'TEXT'],
      ['devices', 'activation_hash', 'TEXT'],
      ['devices', 'activation_expires', 'INTEGER'],
      ['devices', 'activated_at', 'INTEGER'],
      ['sessions', 'verified_at', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      const columns = this.sqlite.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === column)) this.sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  all<T extends object = SqlRow>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.sqlite.prepare(sql).all(...params) as T[];
  }

  get<T extends object = SqlRow>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.sqlite.prepare(sql).get(...params) as T | undefined;
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number } {
    const result = this.sqlite.prepare(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  /** 在一个事务里执行；抛错时回滚。 */
  transaction<T>(fn: () => T): T {
    this.sqlite.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.sqlite.exec('COMMIT');
      return result;
    } catch (err) {
      this.sqlite.exec('ROLLBACK');
      throw err;
    }
  }

  close(): void {
    this.sqlite.close();
  }
}
