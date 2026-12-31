/**
 * 数据访问层：账号、会话、凭证、主机、连接、技能、知识、设备。
 * 凭证只在 secret 相关方法里解密，其余方法返回的对象里永远没有明文凭证。
 */
import {
  newId,
  skillFileBytes,
  type Annotation,
  type DbConnection,
  type DbConnectionInputValidated,
  type DbSchema,
  type Device,
  type DeviceScope,
  type Knowledge,
  type KnowledgeInputValidated,
  type Platform,
  type Skill,
  type SkillFile,
  type SkillInputValidated,
  type SkillView,
  type SshHost,
  type SshHostInputValidated,
  type SyncBundle,
  type TestResult,
} from '@hub/shared';
import { Secret, TOTP } from 'otpauth';
import { randomKeyBytes, sha256Hex, syncKeyHash, toBase64Url } from '@hub/core';
import type { Db, SqlRow } from './db.ts';
import type { SecretBox } from './secretbox.ts';

export class StoreError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
  }
}

export interface AccountRow {
  id: string;
  username: string;
  password_hash: string;
  capability_version: number;
  created_at: number;
  dsh_imported_at: number | null;
}

interface ResourceRow {
  id: string;
  account_id: string;
  secret_id: string | null;
  data: string;
  created_at: number;
  updated_at: number;
}

interface HostRow extends ResourceRow {
  alias: string;
}

interface ConnectionRow extends ResourceRow {
  name: string;
}

interface DeviceRow {
  ssh_ids: string | null;
  db_ids: string | null;
  activated_at: number | null;
  id: string;
  account_id: string;
  name: string;
  platform: string;
  sync_key_hash: string;
  interval_sec: number;
  auto_sync: number;
  created_at: number;
  last_sync_at: number | null;
  last_version: number | null;
  last_heartbeat_at: number | null;
  revoked_at: number | null;
}

/** 一条已保存的 SSH 凭证：密钥认证时是私钥（可能带口令），其余情况是密码。 */
export interface SshSecret {
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

type Data = Record<string, unknown>;

const parse = <T>(text: string): T => JSON.parse(text) as T;

export class Store {
  private readonly db: Db;
  private readonly secrets: SecretBox;

  constructor(db: Db, secrets: SecretBox) {
    this.db = db;
    this.secrets = secrets;
  }

  // ---------- 账号与会话 ----------

  ensureAdmin(username: string, passwordHash: string): AccountRow {
    const existing = this.accountByUsername(username);
    if (existing) return existing;
    const row: AccountRow = {
      id: newId('acc'),
      username,
      password_hash: passwordHash,
      capability_version: 1,
      created_at: Date.now(),
      dsh_imported_at: null,
    };
    this.db.run(
      'INSERT INTO accounts (id, username, password_hash, capability_version, created_at) VALUES (?, ?, ?, ?, ?)',
      row.id,
      row.username,
      row.password_hash,
      row.capability_version,
      row.created_at,
    );
    return row;
  }

  accountByUsername(username: string): AccountRow | undefined {
    return this.db.get<AccountRow>('SELECT * FROM accounts WHERE username = ?', username);
  }

  listAccounts(): AccountRow[] {
    return this.db.all<AccountRow>('SELECT * FROM accounts ORDER BY created_at ASC, username ASC');
  }

  accountById(id: string): AccountRow | undefined {
    return this.db.get<AccountRow>('SELECT * FROM accounts WHERE id = ?', id);
  }

  /** 新建普通用户。密码只存散列；用户名重复时报错。 */
  createAccount(username: string, passwordHash: string): AccountRow {
    if (this.accountByUsername(username)) throw new StoreError(`用户名 ${username} 已存在`);
    const row: AccountRow = {
      id: newId('acc'),
      username,
      password_hash: passwordHash,
      capability_version: 1,
      created_at: Date.now(),
      dsh_imported_at: null,
    };
    this.db.run(
      'INSERT INTO accounts (id, username, password_hash, capability_version, created_at) VALUES (?, ?, ?, ?, ?)',
      row.id,
      row.username,
      row.password_hash,
      row.capability_version,
      row.created_at,
    );
    return row;
  }

  setPassword(accountId: string, passwordHash: string): void {
    this.db.run('UPDATE accounts SET password_hash = ? WHERE id = ?', passwordHash, accountId);
  }

  usernameOf(accountId: string): string {
    return this.db.get<{ username: string }>('SELECT username FROM accounts WHERE id = ?', accountId)?.username ?? '';
  }

  version(accountId: string): number {
    return this.db.get<{ capability_version: number }>('SELECT capability_version FROM accounts WHERE id = ?', accountId)?.capability_version ?? 0;
  }

  /** 每次改动能力数据都让版本号加一，插件据此判断是否需要拉新包。 */
  private bump(accountId: string): void {
    this.db.run('UPDATE accounts SET capability_version = capability_version + 1 WHERE id = ?', accountId);
  }

  dshImportedAt(accountId: string): number | null {
    return this.db.get<{ dsh_imported_at: number | null }>('SELECT dsh_imported_at FROM accounts WHERE id = ?', accountId)?.dsh_imported_at ?? null;
  }

  markDshImported(accountId: string, at: number): void {
    this.db.run('UPDATE accounts SET dsh_imported_at = ? WHERE id = ?', at, accountId);
  }

  createSession(accountId: string, token: string, ttlMs: number): void {
    this.db.run('INSERT INTO sessions (id, account_id, expires_at, verified_at) VALUES (?, ?, ?, ?)', sha256Hex(token), accountId, Date.now() + ttlMs, Date.now());
  }

  hasTotp(id: string): boolean {
    return !!this.db.get('SELECT 1 FROM account_totp WHERE account_id=? AND pending_session IS NULL', id);
  }

  beginTotp(id: string, session: string) {
    return this.db.transaction(() => {
      if (this.hasTotp(id)) throw new StoreError('已启用动态验证码', 409);
      this.removeTotp(id);
      const seed = new Secret({ size: 20 }).base32;
      const recovery = toBase64Url(randomKeyBytes());
      const secretId = this.putSecret(id, seed);
      this.db.run('INSERT INTO account_totp(account_id,secret_id,recovery_hash,pending_session,expires_at) VALUES (?,?,?,?,?)',
        id, secretId, sha256Hex(recovery), sha256Hex(session), Date.now() + 600_000);
      return { seed, recovery };
    });
  }

  removeTotp(id: string): void {
    const row = this.db.get<{ secret_id: string }>('SELECT secret_id FROM account_totp WHERE account_id=?', id);
    if (row) {
      this.db.run('DELETE FROM account_totp WHERE account_id=?', id);
      this.deleteSecret(row.secret_id);
    }
  }

  verifyTotp(id: string, token: string, enrollmentSession?: string): boolean {
    const row = this.db.get<{
      secret_id: string; pending_session: string | null; expires_at: number | null;
      last_counter: number | null; recovery_hash: string;
    }>('SELECT * FROM account_totp WHERE account_id=?', id);
    if (!row || row.pending_session !== (enrollmentSession ? sha256Hex(enrollmentSession) : null)) return false;
    const timestamp = Date.now();
    if (row.expires_at !== null && row.expires_at <= timestamp) return false;
    if (!enrollmentSession && sha256Hex(token) === row.recovery_hash) {
      this.db.transaction(() => {
        this.removeTotp(id);
        this.deleteSessionsOf(id);
        this.audit(id, '已用恢复码解除两步验证');
      });
      return true;
    }
    if (!/^\d{6}$/.test(token)) return false;
    const otp = new TOTP({ secret: this.secretText(id, row.secret_id)! });
    const delta = otp.validate({ token, timestamp, window: 1, afterCounter: row.last_counter });
    if (delta === null) return false;
    const counter = TOTP.counter({ timestamp }) + delta;
    return this.db.run('UPDATE account_totp SET pending_session=NULL, expires_at=NULL, last_counter=? WHERE account_id=? AND (last_counter IS NULL OR last_counter < ?)',
      counter, id, counter).changes === 1;
  }

  recentlyVerified(token: string): boolean {
    return !!this.db.get('SELECT 1 FROM sessions WHERE id = ? AND verified_at > ?', sha256Hex(token), Date.now() - 10 * 60_000);
  }

  verifySession(token: string): void {
    this.db.run('UPDATE sessions SET verified_at = ? WHERE id = ?', Date.now(), sha256Hex(token));
  }

  audit(accountId: string, action: string, target = ''): void {
    this.db.run('INSERT INTO security_events(account_id,action,target,created_at) VALUES(?,?,?,?)', accountId, action, target, Date.now());
    this.db.run('DELETE FROM security_events WHERE account_id = ? AND seq <= (SELECT seq FROM security_events WHERE account_id = ? ORDER BY seq DESC LIMIT 1 OFFSET 10000)', accountId, accountId);
  }

  securityEvents(accountId: string) {
    return this.db.all('SELECT seq, action, target, created_at AS at FROM security_events WHERE account_id = ? ORDER BY seq DESC LIMIT 100', accountId);
  }

  accountForSession(token: string): string | undefined {
    const id = sha256Hex(token);
    const row = this.db.get<{ account_id: string; expires_at: number }>('SELECT account_id, expires_at FROM sessions WHERE id = ?', id);
    if (!row) return undefined;
    if (row.expires_at < Date.now()) {
      this.db.run('DELETE FROM sessions WHERE id = ?', id);
      return undefined;
    }
    return row.account_id;
  }

  deleteSession(token: string): void {
    this.db.run('DELETE FROM sessions WHERE id = ?', sha256Hex(token));
  }

  /** 删掉一个账号的全部会话；keepToken 对应的那一个（正在用的）留下。 */
  deleteSessionsOf(accountId: string, keepToken?: string): void {
    const keep = keepToken ? sha256Hex(keepToken) : null;
    this.db.run('DELETE FROM sessions WHERE account_id = ? AND (? IS NULL OR id <> ?)', accountId, keep, keep);
  }

  /**
   * 删除账号和它名下的一切。库里没有外键，关联的行要在这里逐表清掉；
   * 设备导出到磁盘上的插件包由调用方先删，那需要每台设备的平台和 id。
   */
  deleteAccount(accountId: string): void {
    this.db.transaction(() => {
      this.db.run('DELETE FROM db_schemas WHERE connection_id IN (SELECT id FROM db_connections WHERE account_id = ?)', accountId);
      this.db.run('DELETE FROM annotations WHERE connection_id IN (SELECT id FROM db_connections WHERE account_id = ?)', accountId);
      // 凭证既按账号删，也按主机和连接引用的 id 删：两边对不上时也不留孤儿
      this.db.run(
        'DELETE FROM secrets WHERE account_id = ? OR id IN (SELECT secret_id FROM ssh_hosts WHERE account_id = ?) OR id IN (SELECT secret_id FROM db_connections WHERE account_id = ?)',
        accountId,
        accountId,
        accountId,
      );
      for (const table of ['account_totp', 'account_host_keys', 'security_events', 'ssh_hosts', 'db_connections', 'skills', 'knowledge', 'devices', 'sessions']) {
        this.db.run(`DELETE FROM ${table} WHERE account_id = ?`, accountId);
      }
      this.db.run('DELETE FROM accounts WHERE id = ?', accountId);
    });
  }

  // ---------- 凭证 ----------

  private putSecret(accountId: string, plaintext: string): string {
    const id = newId('sec');
    this.db.run('INSERT INTO secrets (id, account_id, ciphertext, created_at) VALUES (?, ?, ?, ?)', id, accountId, this.secrets.seal(id, plaintext), Date.now());
    return id;
  }

  private secretText(accountId: string, id: string): string | null {
    const row = this.db.get<{ ciphertext: string }>('SELECT ciphertext FROM secrets WHERE account_id = ? AND id = ?', accountId, id);
    return row ? this.secrets.unseal(id, row.ciphertext) : null;
  }

  private deleteSecret(id: string | null): void {
    if (id) this.db.run('DELETE FROM secrets WHERE id = ?', id);
  }

  // ---------- SSH 主机 ----------

  migrateHostKeys(legacy: () => Record<string, string>): void {
    this.db.transaction(() => {
      if (!this.db.run("INSERT OR IGNORE INTO migrations(name) VALUES('account_host_keys')").changes) return;
      const pins = legacy();
      for (const account of this.listAccounts()) {
        // 冻结既有设备可访问的目标清单，避免自动扩大到将来新增的主机和数据库。
        const hosts = this.listSshHosts(account.id);
        const dbs = this.listDbConnections(account.id);
        this.db.run('UPDATE devices SET ssh_ids = COALESCE(ssh_ids, ?), db_ids = COALESCE(db_ids, ?) WHERE account_id = ?',
          JSON.stringify(hosts.map((h) => h.id)), JSON.stringify(dbs.map((d) => d.id)), account.id);
        for (const { host, port } of hosts) {
          const fingerprint = pins[host.toLowerCase() + ':' + port];
          if (fingerprint) this.checkHostKey(account.id, host, port, fingerprint);
        }
      }
      // 使旧设备下次同步时也能替换包含凭证的快照。
      this.db.run('UPDATE accounts SET capability_version = capability_version + 1');
    });
  }

  checkHostKey(accountId: string, host: string, port: number, fingerprint: string) {
    const key = [accountId, host.toLowerCase(), port];
    const { changes } = this.db.run('INSERT OR IGNORE INTO account_host_keys VALUES (?,?,?,?)', ...key, fingerprint);
    const known = changes === 0;
    const ok = this.db.get<{ fingerprint: string }>('SELECT fingerprint FROM account_host_keys WHERE account_id=? AND host=? AND port=?', ...key)?.fingerprint === fingerprint;
    return { ok, known, changed: !ok, fingerprint };
  }

  hostKeys(accountId: string) {
    return this.db.all('SELECT host, port, fingerprint FROM account_host_keys WHERE account_id=? ORDER BY host,port', accountId);
  }

  forgetHostKey(accountId: string, host: string, port: number) {
    this.db.run('DELETE FROM account_host_keys WHERE account_id=? AND host=? AND port=?', accountId, host.toLowerCase(), port);
    this.audit(accountId, '清除主机指纹');
  }

  private patchData(table: 'ssh_hosts' | 'db_connections', id: string, patch: Data): void {
    const row = this.db.get<{ data: string }>(`SELECT data FROM ${table} WHERE id = ?`, id);
    if (!row) throw new StoreError('记录不存在', 404);
    this.db.run(`UPDATE ${table} SET data = ? WHERE id = ?`, JSON.stringify({ ...parse<Data>(row.data), ...patch }), id);
  }

  private toHost(row: HostRow): SshHost {
    const data = parse<Data>(row.data);
    return { id: row.id, alias: row.alias, ...data, hasSecret: row.secret_id !== null, createdAt: row.created_at, updatedAt: row.updated_at } as SshHost;
  }

  listSshHosts(accountId: string): SshHost[] {
    return this.db.all<HostRow>('SELECT * FROM ssh_hosts WHERE account_id = ? ORDER BY alias', accountId).map((r) => this.toHost(r));
  }

  getSshHost(accountId: string, id: string): SshHost | undefined {
    const row = this.db.get<HostRow>('SELECT * FROM ssh_hosts WHERE account_id = ? AND id = ?', accountId, id);
    return row ? this.toHost(row) : undefined;
  }

  createSshHost(accountId: string, input: SshHostInputValidated): SshHost {
    return this.db.transaction(() => {
      if (this.db.get('SELECT 1 FROM ssh_hosts WHERE account_id = ? AND alias = ?', accountId, input.alias)) {
        throw new StoreError(`别名 ${input.alias} 已存在`);
      }
      const now = Date.now();
      const id = newId('ssh');
      this.db.run(
        'INSERT INTO ssh_hosts (id, account_id, alias, secret_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        accountId,
        input.alias,
        this.secretIdFor(accountId, input),
        JSON.stringify(hostData(input, null)),
        now,
        now,
      );
      this.bump(accountId);
      return this.getSshHost(accountId, id)!;
    });
  }

  /** input 是完整的表单；凭证字段没传就保留原值，传空串表示清除。 */
  updateSshHost(accountId: string, id: string, input: SshHostInputValidated): SshHost {
    return this.db.transaction(() => {
      const row = this.needHostRow(accountId, id);
      if (this.db.get('SELECT 1 FROM ssh_hosts WHERE account_id = ? AND alias = ? AND id <> ?', accountId, input.alias, id)) {
        throw new StoreError(`别名 ${input.alias} 已存在`);
      }
      const keepSecret = input.password === undefined && input.privateKey === undefined;
      let secretId = row.secret_id;
      if (!keepSecret) {
        this.deleteSecret(row.secret_id);
        secretId = this.secretIdFor(accountId, input);
      }
      const lastTest = keepSecret && secretId === row.secret_id ? (parse<Data>(row.data).lastTest as TestResult | null) : null;
      this.db.run(
        'UPDATE ssh_hosts SET alias = ?, secret_id = ?, data = ?, updated_at = ? WHERE id = ?',
        input.alias,
        secretId,
        JSON.stringify(hostData(input, lastTest)),
        Date.now(),
        id,
      );
      this.bump(accountId);
      return this.getSshHost(accountId, id)!;
    });
  }

  deleteSshHost(accountId: string, id: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.get<HostRow>('SELECT * FROM ssh_hosts WHERE account_id = ? AND id = ?', accountId, id);
      if (!row) return false;
      this.deleteSecret(row.secret_id);
      this.db.run('DELETE FROM ssh_hosts WHERE id = ?', id);
      this.bump(accountId);
      return true;
    });
  }

  /** 含明文，只能在服务端内部用于建连，不能放进任何响应。 */
  sshSecret(accountId: string, id: string): SshSecret | null {
    const row = this.needHostRow(accountId, id);
    if (!row.secret_id) return null;
    const text = this.secretText(accountId, row.secret_id);
    if (text === null) return null;
    return parse<Data>(row.data).authKind === 'key' ? parse<SshSecret>(text) : { password: text };
  }

  recordSshTest(accountId: string, id: string, result: TestResult): SshHost {
    this.patchData('ssh_hosts', id, { lastTest: result });
    return this.getSshHost(accountId, id)!;
  }

  private secretIdFor(accountId: string, input: SshHostInputValidated): string | null {
    if (input.authKind === 'key') {
      if (!input.privateKey) return null;
      const secret: SshSecret = { privateKey: input.privateKey };
      if (input.passphrase) secret.passphrase = input.passphrase;
      return this.putSecret(accountId, JSON.stringify(secret));
    }
    return input.password ? this.putSecret(accountId, input.password) : null;
  }

  private needHostRow(accountId: string, id: string): HostRow {
    const row = this.db.get<HostRow>('SELECT * FROM ssh_hosts WHERE account_id = ? AND id = ?', accountId, id);
    if (!row) throw new StoreError('主机不存在', 404);
    return row;
  }

  // ---------- 数据库连接 ----------

  private toConnection(row: ConnectionRow): DbConnection {
    const data = parse<Data>(row.data);
    return { id: row.id, name: row.name, ...data, hasSecret: row.secret_id !== null, createdAt: row.created_at, updatedAt: row.updated_at } as DbConnection;
  }

  listDbConnections(accountId: string): DbConnection[] {
    return this.db.all<ConnectionRow>('SELECT * FROM db_connections WHERE account_id = ? ORDER BY name', accountId).map((r) => this.toConnection(r));
  }

  getDbConnection(accountId: string, id: string): DbConnection | undefined {
    const row = this.db.get<ConnectionRow>('SELECT * FROM db_connections WHERE account_id = ? AND id = ?', accountId, id);
    return row ? this.toConnection(row) : undefined;
  }

  createDbConnection(accountId: string, input: DbConnectionInputValidated): DbConnection {
    return this.db.transaction(() => {
      if (this.db.get('SELECT 1 FROM db_connections WHERE account_id = ? AND name = ?', accountId, input.name)) {
        throw new StoreError(`连接名 ${input.name} 已存在`);
      }
      const now = Date.now();
      const id = newId('db');
      this.db.run(
        'INSERT INTO db_connections (id, account_id, name, secret_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id,
        accountId,
        input.name,
        input.password ? this.putSecret(accountId, input.password) : null,
        JSON.stringify(connectionData(input, { lastTest: null, lastCollectedAt: null })),
        now,
        now,
      );
      this.bump(accountId);
      return this.getDbConnection(accountId, id)!;
    });
  }

  updateDbConnection(accountId: string, id: string, input: DbConnectionInputValidated): DbConnection {
    return this.db.transaction(() => {
      const row = this.needConnectionRow(accountId, id);
      if (this.db.get('SELECT 1 FROM db_connections WHERE account_id = ? AND name = ? AND id <> ?', accountId, input.name, id)) {
        throw new StoreError(`连接名 ${input.name} 已存在`);
      }
      const keepSecret = input.password === undefined;
      let secretId = row.secret_id;
      if (!keepSecret) {
        this.deleteSecret(row.secret_id);
        secretId = input.password ? this.putSecret(accountId, input.password) : null;
      }
      const previous = parse<Data>(row.data);
      this.db.run(
        'UPDATE db_connections SET name = ?, secret_id = ?, data = ?, updated_at = ? WHERE id = ?',
        input.name,
        secretId,
        JSON.stringify(
          connectionData(input, {
            lastTest: keepSecret ? ((previous.lastTest as TestResult | null | undefined) ?? null) : null,
            lastCollectedAt: (previous.lastCollectedAt as number | null | undefined) ?? null,
          }),
        ),
        Date.now(),
        id,
      );
      this.db.run('DELETE FROM db_schemas WHERE connection_id = ?', id);
      this.bump(accountId);
      return this.getDbConnection(accountId, id)!;
    });
  }

  deleteDbConnection(accountId: string, id: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.get<ConnectionRow>('SELECT * FROM db_connections WHERE account_id = ? AND id = ?', accountId, id);
      if (!row) return false;
      this.deleteSecret(row.secret_id);
      this.db.run('DELETE FROM db_connections WHERE id = ?', id);
      this.db.run('DELETE FROM db_schemas WHERE connection_id = ?', id);
      this.db.run('DELETE FROM annotations WHERE connection_id = ?', id);
      this.bump(accountId);
      return true;
    });
  }

  /** 含明文，只能在服务端内部用于建连。 */
  dbSecret(accountId: string, id: string): string | null {
    const row = this.needConnectionRow(accountId, id);
    return row.secret_id ? this.secretText(accountId, row.secret_id) : null;
  }

  recordDbTest(accountId: string, id: string, result: TestResult): DbConnection {
    this.patchData('db_connections', id, { lastTest: result });
    return this.getDbConnection(accountId, id)!;
  }

  /** 保存采集到的表结构；连接信息变了之后表结构要重新采集。 */
  saveSchema(accountId: string, connectionId: string, schema: DbSchema): DbSchema {
    this.db.transaction(() => {
      this.needConnectionRow(accountId, connectionId);
      this.db.run(
        `INSERT INTO db_schemas (connection_id, json, collected_at) VALUES (?, ?, ?)
         ON CONFLICT (connection_id) DO UPDATE SET json = excluded.json, collected_at = excluded.collected_at`,
        connectionId,
        JSON.stringify(schema),
        schema.collectedAt,
      );
      this.patchData('db_connections', connectionId, { lastCollectedAt: schema.collectedAt });
      this.bump(accountId);
    });
    return this.schema(accountId, connectionId)!;
  }

  schema(accountId: string, connectionId: string): DbSchema | undefined {
    this.needConnectionRow(accountId, connectionId);
    const row = this.db.get<{ json: string }>('SELECT json FROM db_schemas WHERE connection_id = ?', connectionId);
    return row ? this.withAnnotations(connectionId, parse<DbSchema>(row.json)) : undefined;
  }

  /** 写一条业务说明；说明为空表示删除。表结构里的 note 来自这里，数据库自带的注释放在 comment。 */
  setAnnotation(accountId: string, connectionId: string, input: Annotation): DbSchema | undefined {
    this.needConnectionRow(accountId, connectionId);
    const columnName = input.columnName ?? '';
    if (input.note.trim()) {
      this.db.run(
        `INSERT INTO annotations (connection_id, schema_name, table_name, column_name, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (connection_id, schema_name, table_name, column_name) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`,
        connectionId,
        input.schemaName,
        input.tableName,
        columnName,
        input.note.trim(),
        Date.now(),
      );
    } else {
      this.db.run(
        'DELETE FROM annotations WHERE connection_id = ? AND schema_name = ? AND table_name = ? AND column_name = ?',
        connectionId,
        input.schemaName,
        input.tableName,
        columnName,
      );
    }
    this.bump(accountId);
    return this.schema(accountId, connectionId);
  }

  private withAnnotations(connectionId: string, schema: DbSchema): DbSchema {
    const rows = this.db.all<{ schema_name: string; table_name: string; column_name: string; note: string }>(
      'SELECT schema_name, table_name, column_name, note FROM annotations WHERE connection_id = ?',
      connectionId,
    );
    const tableNotes = new Map<string, string>();
    const columnNotes = new Map<string, string>();
    for (const r of rows) {
      const key = `${r.schema_name}.${r.table_name}`;
      if (r.column_name) columnNotes.set(`${key}.${r.column_name}`, r.note);
      else tableNotes.set(key, r.note);
    }
    return {
      ...schema,
      tables: schema.tables.map((t) => ({
        ...t,
        note: tableNotes.get(`${t.schema}.${t.name}`) ?? '',
        columns: t.columns.map((c) => ({ ...c, note: columnNotes.get(`${t.schema}.${t.name}.${c.name}`) ?? '' })),
      })),
    };
  }

  /** 已采集的表结构（带人工标注），key 为连接 id；给同步包用。 */
  schemasForSync(accountId: string, connections: DbConnection[]): Record<string, DbSchema> {
    const out: Record<string, DbSchema> = {};
    for (const conn of connections) {
      const schema = this.schema(accountId, conn.id);
      if (schema) out[conn.id] = schema;
    }
    return out;
  }

  private needConnectionRow(accountId: string, id: string): ConnectionRow {
    const row = this.db.get<ConnectionRow>('SELECT * FROM db_connections WHERE account_id = ? AND id = ?', accountId, id);
    if (!row) throw new StoreError('连接不存在', 404);
    return row;
  }

  // ---------- 技能与知识 ----------

  /** 接口用的列表：附属文件只带清单，不带内容。 */
  listSkills(accountId: string): SkillView[] {
    return this.db.all('SELECT * FROM skills WHERE account_id = ? ORDER BY name', accountId).map((row) => skillView(toSkill(row)));
  }

  getSkill(accountId: string, id: string): SkillView | undefined {
    const row = this.db.get('SELECT * FROM skills WHERE account_id = ? AND id = ?', accountId, id);
    return row ? skillView(toSkill(row)) : undefined;
  }

  /** 带附属文件内容的完整技能，只给同步包用。 */
  private skillsForSync(accountId: string): Skill[] {
    return this.db.all('SELECT * FROM skills WHERE account_id = ? ORDER BY name', accountId).map(toSkill);
  }

  createSkill(accountId: string, input: SkillInputValidated): SkillView {
    return this.db.transaction(() => {
      this.checkName('skills', accountId, input.name);
      const id = newId('skill');
      const now = Date.now();
      this.db.run(
        'INSERT INTO skills (id, account_id, name, description, body, enabled, files, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        accountId,
        input.name,
        input.description,
        input.body,
        input.enabled ? 1 : 0,
        filesJson(input.files ?? []),
        now,
        now,
      );
      this.bump(accountId);
      return this.getSkill(accountId, id)!;
    });
  }

  /** 请求里不带 files 表示附属文件保持不变（页面上编辑正文时就是这样）。 */
  updateSkill(accountId: string, id: string, input: SkillInputValidated): SkillView {
    return this.db.transaction(() => {
      this.needItem('skills', accountId, id, '技能');
      this.checkName('skills', accountId, input.name, id);
      const row = this.db.get<SqlRow>('SELECT files FROM skills WHERE id = ?', id);
      this.db.run(
        'UPDATE skills SET name = ?, description = ?, body = ?, enabled = ?, files = ?, updated_at = ? WHERE id = ?',
        input.name,
        input.description,
        input.body,
        input.enabled ? 1 : 0,
        filesJson(input.files ?? parseSkillFiles(row?.files)),
        Date.now(),
        id,
      );
      this.bump(accountId);
      return this.getSkill(accountId, id)!;
    });
  }

  deleteSkill(accountId: string, id: string): boolean {
    return this.deleteItem('skills', accountId, id);
  }

  listKnowledge(accountId: string): Knowledge[] {
    return this.db.all('SELECT * FROM knowledge WHERE account_id = ? ORDER BY name', accountId).map(toKnowledge);
  }

  getKnowledge(accountId: string, id: string): Knowledge | undefined {
    const row = this.db.get('SELECT * FROM knowledge WHERE account_id = ? AND id = ?', accountId, id);
    return row ? toKnowledge(row) : undefined;
  }

  createKnowledge(accountId: string, input: KnowledgeInputValidated): Knowledge {
    return this.db.transaction(() => {
      this.checkName('knowledge', accountId, input.name);
      const id = newId('kn');
      const now = Date.now();
      this.db.run(
        'INSERT INTO knowledge (id, account_id, name, description, format, content, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        accountId,
        input.name,
        input.description,
        input.format,
        input.content,
        input.enabled ? 1 : 0,
        now,
        now,
      );
      this.bump(accountId);
      return this.getKnowledge(accountId, id)!;
    });
  }

  updateKnowledge(accountId: string, id: string, input: KnowledgeInputValidated): Knowledge {
    return this.db.transaction(() => {
      this.needItem('knowledge', accountId, id, '知识条目');
      this.checkName('knowledge', accountId, input.name, id);
      this.db.run(
        'UPDATE knowledge SET name = ?, description = ?, format = ?, content = ?, enabled = ?, updated_at = ? WHERE id = ?',
        input.name,
        input.description,
        input.format,
        input.content,
        input.enabled ? 1 : 0,
        Date.now(),
        id,
      );
      this.bump(accountId);
      return this.getKnowledge(accountId, id)!;
    });
  }

  deleteKnowledge(accountId: string, id: string): boolean {
    return this.deleteItem('knowledge', accountId, id);
  }

  private checkName(table: 'skills' | 'knowledge', accountId: string, name: string, excludeId?: string): void {
    const dup =
      excludeId === undefined
        ? this.db.get(`SELECT id FROM ${table} WHERE account_id = ? AND name = ?`, accountId, name)
        : this.db.get(`SELECT id FROM ${table} WHERE account_id = ? AND name = ? AND id <> ?`, accountId, name, excludeId);
    if (dup) throw new StoreError(`${name} 已存在`);
  }

  private needItem(table: 'skills' | 'knowledge', accountId: string, id: string, label: string): void {
    if (!this.db.get(`SELECT id FROM ${table} WHERE account_id = ? AND id = ?`, accountId, id)) throw new StoreError(`${label}不存在`, 404);
  }

  private deleteItem(table: 'skills' | 'knowledge', accountId: string, id: string): boolean {
    return this.db.transaction(() => {
      const { changes } = this.db.run(`DELETE FROM ${table} WHERE account_id = ? AND id = ?`, accountId, id);
      if (changes > 0) this.bump(accountId);
      return changes > 0;
    });
  }

  // ---------- 设备 ----------

  private toDevice(row: DeviceRow): Device {
    return {
      id: row.id,
      name: row.name,
      platform: row.platform as Platform,
      intervalSec: row.interval_sec,
      autoSync: Number(row.auto_sync) === 1,
      createdAt: row.created_at,
      lastSyncAt: row.last_sync_at,
      lastVersion: row.last_version,
      lastHeartbeatAt: row.last_heartbeat_at,
      revokedAt: row.revoked_at,
      sshHostIds: row.ssh_ids === null ? null : JSON.parse(row.ssh_ids),
      dbConnectionIds: row.db_ids === null ? null : JSON.parse(row.db_ids),
      activatedAt: row.activated_at,
    };
  }

  listDevices(accountId: string): Device[] {
    return this.db.all<DeviceRow>('SELECT * FROM devices WHERE account_id = ? ORDER BY created_at DESC', accountId).map((r) => this.toDevice(r));
  }

  getDevice(accountId: string, id: string): Device | undefined {
    const row = this.db.get<DeviceRow>('SELECT * FROM devices WHERE account_id = ? AND id = ?', accountId, id);
    return row ? this.toDevice(row) : undefined;
  }

  private checkScope(accountId: string, scope: DeviceScope): void {
    const hosts = new Set(this.listSshHosts(accountId).map((h) => h.id));
    const dbs = new Set(this.listDbConnections(accountId).map((d) => d.id));
    if (scope.sshHostIds?.some((id) => !hosts.has(id)) || scope.dbConnectionIds?.some((id) => !dbs.has(id))) {
      throw new StoreError('授权目标不存在或无权访问', 403);
    }
  }

  createDevice(accountId: string, input: DeviceScope & { name: string; platform: Platform; intervalSec: number; autoSync: boolean }): { device: Device } {
    this.checkScope(accountId, input);
    const id = newId('dev');
    this.db.run(
      'INSERT INTO devices (id, account_id, name, platform, sync_key_hash, interval_sec, auto_sync, created_at, ssh_ids, db_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, accountId, input.name, input.platform, '', input.intervalSec, input.autoSync ? 1 : 0, Date.now(),
      JSON.stringify(input.sshHostIds), JSON.stringify(input.dbConnectionIds),
    );
    this.audit(accountId, '创建设备', id);
    return { device: this.getDevice(accountId, id)! };
  }

  updateDevice(accountId: string, id: string, input: Partial<DeviceScope> & { intervalSec: number; autoSync: boolean }): Device {
    const current = this.getDevice(accountId, id);
    if (!current) throw new StoreError('设备不存在', 404);
    const scope = { ...current, ...input };
    this.checkScope(accountId, scope);
    this.db.transaction(() => {
      this.db.run('UPDATE devices SET interval_sec = ?, auto_sync = ?, ssh_ids = ?, db_ids = ?, activation_hash = NULL WHERE id = ?',
        input.intervalSec, input.autoSync ? 1 : 0, JSON.stringify(scope.sshHostIds), JSON.stringify(scope.dbConnectionIds), id);
      this.bump(accountId);
      this.audit(accountId, '修改设备授权', id);
    });
    return this.getDevice(accountId, id)!;
  }

  issueActivation(accountId: string, id: string): string {
    const code = 'activate_' + toBase64Url(randomKeyBytes());
    const { changes } = this.db.run('UPDATE devices SET activation_hash = ?, activation_expires = ? WHERE account_id = ? AND id = ? AND revoked_at IS NULL',
      sha256Hex(code), Date.now() + 600_000, accountId, id);
    if (!changes) throw new StoreError('设备不存在或已撤销', 409);
    this.audit(accountId, '生成一次性激活码', id);
    return code;
  }

  validActivation(id: string, code: string): boolean {
    return !!this.db.get('SELECT 1 FROM devices WHERE id = ? AND activation_hash = ? AND activation_expires > ? AND revoked_at IS NULL',
      id, sha256Hex(code), Date.now());
  }

  activate(id: string, code: string): string {
    return this.db.transaction(() => {
      const key = toBase64Url(randomKeyBytes());
      const now = Date.now();
      const row = this.db.get<{ account_id: string }>(
        'UPDATE devices SET sync_key_hash = ?, activated_at = ?, activation_hash = NULL, activation_expires = NULL WHERE id = ? AND activation_hash = ? AND activation_expires > ? AND revoked_at IS NULL RETURNING account_id',
        syncKeyHash(key), now, id, sha256Hex(code), now);
      if (!row) throw new StoreError('激活码已使用、已过期或设备已撤销，请重新导出', 401);
      this.audit(row.account_id, '设备已激活', id);
      return key;
    });
  }

  revokeDevice(accountId: string, id: string): Device {
    if (!this.getDevice(accountId, id)) throw new StoreError('设备不存在', 404);
    this.db.run('UPDATE devices SET activation_hash = NULL, revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
    return this.getDevice(accountId, id)!;
  }

  /** 删除设备记录。磁盘上导出的插件包由调用方清理。 */
  deleteDevice(accountId: string, id: string): boolean {
    if (!this.getDevice(accountId, id)) throw new StoreError('设备不存在', 404);
    this.db.run('DELETE FROM devices WHERE id = ?', id);
    return true;
  }

  rotateDeviceKey(accountId: string, id: string): void {
    if (!this.getDevice(accountId, id)) throw new StoreError('设备不存在', 404);
    this.db.run("UPDATE devices SET sync_key_hash = '', activation_hash = NULL, activated_at = NULL, revoked_at = NULL WHERE id = ?", id);
  }

  /** 同步接口的鉴权：按凭证散列找设备；已撤销的当作不存在。 */
  deviceByKey(deviceId: string, syncKey: string): DeviceRow | undefined {
    const row = this.db.get<DeviceRow>('SELECT * FROM devices WHERE id = ? AND sync_key_hash = ?', deviceId, syncKeyHash(syncKey));
    return row && row.revoked_at === null ? row : undefined;
  }

  /** 只在同步成功时更新；失败时保留上一次成功的版本号。 */
  recordSyncOk(deviceId: string, version: number): void {
    this.db.run('UPDATE devices SET last_sync_at = ?, last_version = ? WHERE id = ?', Date.now(), version, deviceId);
  }

  /** 心跳：插件每回来问"有没有新版本"都记一笔，数据没变化也会更新。 */
  recordHeartbeat(deviceId: string): void {
    this.db.run('UPDATE devices SET last_heartbeat_at = ? WHERE id = ?', Date.now(), deviceId);
  }

  // ---------- 同步包 ----------

  /** 概览与同步清单用的计数，不解密任何凭证。 */
  counts(accountId: string): { sshHosts: number; dbConnections: number; tables: number; skills: number; knowledge: number; devices: number } {
    const count = (sql: string, ...params: string[]) => this.db.get<{ n: number }>(sql, ...params)?.n ?? 0;
    let tables = 0;
    for (const row of this.db.all<{ json: string }>('SELECT s.json FROM db_schemas s JOIN db_connections c ON c.id = s.connection_id WHERE c.account_id = ?', accountId)) {
      tables += (parse<{ tables: unknown[] }>(row.json).tables ?? []).length;
    }
    return {
      sshHosts: count('SELECT COUNT(*) AS n FROM ssh_hosts WHERE account_id = ?', accountId),
      dbConnections: count('SELECT COUNT(*) AS n FROM db_connections WHERE account_id = ?', accountId),
      tables,
      skills: count('SELECT COUNT(*) AS n FROM skills WHERE account_id = ?', accountId),
      knowledge: count('SELECT COUNT(*) AS n FROM knowledge WHERE account_id = ?', accountId),
      devices: count('SELECT COUNT(*) AS n FROM devices WHERE account_id = ? AND revoked_at IS NULL', accountId),
    };
  }

  targets(accountId: string, scope: DeviceScope) {
    const ssh = scope.sshHostIds === null ? null : new Set(scope.sshHostIds);
    const db = scope.dbConnectionIds === null ? null : new Set(scope.dbConnectionIds);
    return {
      sshHosts: this.listSshHosts(accountId).filter((h) => !ssh || ssh.has(h.id)),
      dbConnections: this.listDbConnections(accountId).filter((c) => !db || db.has(c.id)),
    };
  }

  bundleFor(accountId: string, scope: DeviceScope = { sshHostIds: [], dbConnectionIds: [] }): Omit<SyncBundle, 'serverTime'> {
    return this.db.transaction(() => {
      const targets = this.targets(accountId, scope);
      return {
        v: this.version(accountId), ...targets,
        skills: this.skillsForSync(accountId),
        knowledge: this.listKnowledge(accountId),
        schemas: this.schemasForSync(accountId, targets.dbConnections),
      };
    });
  }
}

function hostData(input: SshHostInputValidated, lastTest: TestResult | null): Data {
  return {
    host: input.host,
    port: input.port,
    user: input.user,
    authKind: input.authKind,
    env: input.env ?? '',
    tags: input.tags ?? [],
    description: input.description ?? '',
    proxyJump: input.proxyJump ?? [],
    timeoutMs: input.timeoutMs ?? 15_000,
    lastTest,
  };
}

function connectionData(
  input: DbConnectionInputValidated,
  keep: { lastTest: TestResult | null; lastCollectedAt: number | null },
): Data {
  return {
    engine: input.engine,
    host: input.host,
    port: input.port,
    database: input.database,
    user: input.user,
    ssl: input.ssl,
    sshHostId: input.sshHostId ?? null,
    readOnly: input.readOnly,
    rowLimit: input.rowLimit,
    queryTimeoutSec: input.queryTimeoutSec,
    redactColumns: input.redactColumns,
    notes: input.notes ?? '',
    lastTest: keep.lastTest,
    lastCollectedAt: keep.lastCollectedAt,
  };
}

function toSkill(row: SqlRow): Skill {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    body: String(row.body),
    enabled: Number(row.enabled) === 1,
    files: parseSkillFiles(row.files),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function parseSkillFiles(value: unknown): SkillFile[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (file): file is SkillFile =>
        file !== null && typeof file === 'object' && typeof file.path === 'string' && (file.encoding === 'utf8' || file.encoding === 'base64') && typeof file.data === 'string',
    );
  } catch {
    return [];
  }
}

function filesJson(files: SkillFile[]): string {
  return JSON.stringify(files);
}

/** 接口里不带附属文件的内容，只带路径和大小。 */
function skillView(skill: Skill): SkillView {
  const { files, ...rest } = skill;
  return { ...rest, files: files.map((file) => ({ path: file.path, size: skillFileBytes(file) })) };
}

function toKnowledge(row: SqlRow): Knowledge {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description),
    format: String(row.format) as Knowledge['format'],
    content: String(row.content),
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
