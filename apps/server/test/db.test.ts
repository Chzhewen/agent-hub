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
    expect(columnsOf(db, 'devices')).toEqual(['id', 'account_id', 'name', 'platform', 'sync_key_hash', 'interval_sec', 'auto_sync', 'created_at', 'last_sync_at', 'last_version', 'revoked_at', 'last_heartbeat_at']);
    const store = new Store(db, new SecretBox(null, dir, () => {}));
    expect(store.listDevices('a1')).toEqual([
      { id: 'dev_old', name: '旧设备', platform: 'zcode', intervalSec: 300, autoSync: true, createdAt: 1, lastSyncAt: 123, lastVersion: 7, lastHeartbeatAt: null, revokedAt: null },
    ]);
    // 记一次心跳：只动心跳，不动上一次同步的时间和版本
    store.recordHeartbeat('dev_old');
    expect(store.getDevice('a1', 'dev_old')).toMatchObject({ lastSyncAt: 123, lastVersion: 7 });
    expect(store.getDevice('a1', 'dev_old')!.lastHeartbeatAt).toBeGreaterThan(0);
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
