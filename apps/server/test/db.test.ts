/**
 * 数据库升级：用旧版本的库（技能表还没有 files 列，也没有后来加的表）打开，迁移后照常可用。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db.ts';
import { SecretBox } from '../src/secretbox.ts';
import { Store } from '../src/store.ts';

const columnsOf = (db: Db, table: string) => db.all<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).map((column) => column.name);

describe('数据库升级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-db-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('旧库：技能表补上 files 列，缺的表建出来，原有的数据不动；重复迁移无妨', () => {
    const file = join(dir, 'old.db');
    const old = new DatabaseSync(file);
    // 加附属文件之前的技能表；那时候也还没有 devices、annotations 这些表
    old.exec(`CREATE TABLE skills (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      body TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (account_id, name)
    )`);
    old.prepare('INSERT INTO skills (id, account_id, name, description, body, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('s1', 'a1', 'deploy', '发布流程', '# Deploy', 1, 1, 1);
    old.close();

    const db = new Db(file);
    db.migrate();
    db.migrate();

    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((table) => table.name);
    expect(tables).toEqual(expect.arrayContaining(['accounts', 'annotations', 'devices', 'knowledge', 'skills']));
    expect(columnsOf(db, 'skills')).toEqual(['id', 'account_id', 'name', 'description', 'body', 'enabled', 'created_at', 'updated_at', 'files']);

    // 迁移之前就有的技能照常能读：当作没有附属文件
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    expect(store.listSkills('a1')).toEqual([{ id: 's1', name: 'deploy', description: '发布流程', body: '# Deploy', enabled: true, createdAt: 1, updatedAt: 1, files: [] }]);
    expect(store.bundleFor('a1').skills[0]).toMatchObject({ name: 'deploy', files: [] });

    // 迁移后再更新这条旧技能：不报「没有这一列」
    expect(store.updateSkill('a1', 's1', { name: 'deploy', description: '发布流程（改）', body: '# Deploy v2', enabled: true })).toMatchObject({ description: '发布流程（改）', files: [] });
    db.close();
  });

  it('旧库：设备表补上 last_heartbeat_at 列，已有的设备照常读出来', () => {
    const file = join(dir, 'old-devices.db');
    const old = new DatabaseSync(file);
    // 加心跳之前的设备表，带着一条已经同步过的设备
    old.exec(`CREATE TABLE devices (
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
      revoked_at INTEGER
    )`);
    old.prepare('INSERT INTO devices (id, account_id, name, platform, sync_key_hash, interval_sec, auto_sync, created_at, last_sync_at, last_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('dev_old', 'a1', '旧设备', 'zcode', 'hash', 300, 1, 1, 123, 7);
    old.close();

    const db = new Db(file);
    db.migrate();
    expect(columnsOf(db, 'devices')).toEqual(['id', 'account_id', 'name', 'platform', 'sync_key_hash', 'interval_sec', 'auto_sync', 'created_at', 'last_sync_at', 'last_version', 'revoked_at', 'last_heartbeat_at', 'ssh_ids', 'db_ids', 'activation_hash', 'activation_expires', 'activated_at']);
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    expect(store.listDevices('a1')).toEqual([
      { id: 'dev_old', name: '旧设备', platform: 'zcode', intervalSec: 300, autoSync: true, createdAt: 1, lastSyncAt: 123, lastVersion: 7, lastHeartbeatAt: null, revokedAt: null, sshHostIds: null, dbConnectionIds: null, activatedAt: null },
    ]);
    db.migrate();
    expect(store.getDevice('a1', 'dev_old')?.activatedAt).toBeNull();
    // 记一次心跳：只动心跳，不动上一次同步的时间和版本
    store.recordHeartbeat('dev_old');
    expect(store.getDevice('a1', 'dev_old')).toMatchObject({ lastSyncAt: 123, lastVersion: 7 });
    expect(store.getDevice('a1', 'dev_old')!.lastHeartbeatAt).toBeGreaterThan(0);
    db.close();
  });

  it('主机指纹按账号隔离，只迁移旧账号拥有的主机，不重复导入已清除的指纹', () => {
    const db = new Db(':memory:');
    db.migrate();
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    const a = store.createAccount('alpha', 'unused').id;
    const b = store.createAccount('beta', 'unused').id;
    db.run('INSERT INTO ssh_hosts(id, account_id, alias, data, created_at, updated_at) VALUES(?,?,?,?,0,0)',
      'ssh1', a, 'build', JSON.stringify({ host: 'example.org', port: 22 }));
    db.run("INSERT INTO devices(id,account_id,name,platform,sync_key_hash,interval_sec,auto_sync,created_at) VALUES('dev1', ?, 'old', 'codex', 'hash', 300, 1, 0)", a);
    const legacy = () => ({ 'example.org:22': 'key-a', 'unknown:22': 'other' });
    store.migrateHostKeys(legacy);
    expect(store.hostKeys(a)).toHaveLength(1);
    expect(store.getDevice(a, 'dev1')).toMatchObject({ sshHostIds: ['ssh1'], dbConnectionIds: [] });
    expect(store.hostKeys(b)).toEqual([]);
    expect(store.checkHostKey(a, 'example.org', 22, 'key-b').ok).toBe(false);
    expect(store.checkHostKey(b, 'example.org', 22, 'key-b').ok).toBe(true);
    store.forgetHostKey(b, 'example.org', 22);
    expect(store.hostKeys(a)[0]?.fingerprint).toBe('key-a');
    store.forgetHostKey(a, 'example.org', 22);
    store.migrateHostKeys(legacy);
    expect(store.hostKeys(a)).toEqual([]);
    db.close();
  });

  it('激活码限时、单次、绑定到设备，撤销后不能再激活', () => {
    const db = new Db(':memory:');
    db.migrate();
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    const id = store.createAccount('owner', 'unused').id;
    const { device } = store.createDevice(id, { name: 'test', platform: 'codex', intervalSec: 300, autoSync: true, sshHostIds: [], dbConnectionIds: [] });
    const expired = store.issueActivation(id, device.id);
    db.run('UPDATE devices SET activation_expires=0');
    expect(() => store.activate(device.id, expired)).toThrow();
    const pending = store.issueActivation(id, device.id);
    expect(() => store.activate('dev_other', pending)).toThrow();
    const key = store.activate(device.id, pending);
    expect(() => store.activate(device.id, pending)).toThrow();
    const next = store.issueActivation(id, device.id);
    expect(store.deviceByKey(device.id, key)).toBeDefined();
    const replacement = store.activate(device.id, next);
    expect(store.deviceByKey(device.id, key)).toBeUndefined();
    const blocked = store.issueActivation(id, device.id);
    store.revokeDevice(id, device.id);
    expect(store.deviceByKey(device.id, replacement)).toBeUndefined();
    expect(() => store.activate(device.id, blocked)).toThrow();
    db.close();
  });

  it('files 列里不是合法的文件清单时，当作没有附属文件，不让整条技能读不出来', () => {
    const db = new Db(join(dir, 'bad.db'));
    db.migrate();
    for (const [name, files] of [
      ['broken', '{oops'],
      ['not-array', '"x"'],
      ['bad-entry', JSON.stringify([{ path: 'a.txt', encoding: 'utf8', data: 'ok' }, { path: 123 }, null])],
    ] as const) {
      db.run('INSERT INTO skills (id, account_id, name, description, body, enabled, files, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', `skill_${name}`, 'a1', name, '说明', '正文', 1, files, 1, 1);
    }
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    // 清单里像样的那一条留着，其余的丢掉
    expect(store.listSkills('a1').map((skill) => [skill.name, skill.files])).toEqual([
      ['bad-entry', [{ path: 'a.txt', size: 2 }]],
      ['broken', []],
      ['not-array', []],
    ]);
    db.close();
  });
});
