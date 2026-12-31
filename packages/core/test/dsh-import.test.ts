import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultDshPaths, parseDshDatasourceFile, parseDshSshFile } from '../src/dsh-import.ts';

const SSH_FILE = JSON.stringify({
  version: 1,
  hosts: [
    {
      alias: 'build',
      host: '10.0.0.10',
      port: 22,
      user: 'deploy',
      auth: { kind: 'password', password: 'pw-build' },
      proxyJump: [],
      tags: ['办公网'],
      createdAt: 1,
      updatedAt: 2,
      description: '构建机',
    },
    {
      alias: 'db-1',
      host: '10.0.0.11',
      port: 2222,
      user: 'ops',
      auth: { kind: 'password', password: 'pw-db' },
      proxyJump: ['build'],
      tags: [],
      createdAt: 1,
      updatedAt: 2,
      description: '数据库',
    },
    { alias: 'keyed', host: '10.0.0.12', port: 22, user: 'root', auth: { kind: 'key', keyId: 'k1' }, tags: [], description: '' },
    { alias: 'nopw', host: '10.0.0.13', port: 22, user: 'a', auth: { kind: 'password', password: '' }, tags: [] },
    { alias: 'weird', host: '10.0.0.14', port: 22, user: 'a', auth: { kind: 'kerberos' }, tags: [] },
    { host: '10.0.0.15', port: 22, user: 'a', auth: { kind: 'password', password: 'x' } },
  ],
  keys: [],
});

const DS_FILE = JSON.stringify({
  version: 1,
  connections: [
    { id: 'c1', name: 'order-mysql', kind: 'mysql', readOnly: true, host: '10.0.0.21', port: 3306, database: 'orders', user: 'ro', ssl: false, notes: '订单库', password: 'pw-mysql' },
    { id: 'c2', name: 'bi-doris', kind: 'doris', readOnly: true, host: '10.0.0.22', port: 9030, database: 'ads', user: 'ro', ssl: false, notes: '' },
    { id: 'c3', name: 'meta-pg', kind: 'postgres', readOnly: false, host: '10.0.0.23', port: 5432, database: 'meta', user: 'app', ssl: true, notes: '元数据' },
    { id: 'c4', name: 'local-sqlite', kind: 'sqlite', readOnly: true, host: '', port: 0, database: 'x.db', user: '', ssl: false },
  ],
});

describe('parseDshSshFile', () => {
  it('导入密码认证主机，保留端口、跳板、标签、描述', () => {
    const r = parseDshSshFile(SSH_FILE);
    expect(r.hosts).toHaveLength(4);
    expect(r.hosts[0]).toMatchObject({ alias: 'build', host: '10.0.0.10', port: 22, user: 'deploy', authKind: 'password', password: 'pw-build', tags: ['办公网'], description: '构建机' });
    expect(r.hosts[1]).toMatchObject({ alias: 'db-1', port: 2222, proxyJump: ['build'], password: 'pw-db' });
  });

  it('密钥认证与空密码的主机只导入信息，并标记需要补填凭证', () => {
    const r = parseDshSshFile(SSH_FILE);
    expect(r.hosts[2]).toMatchObject({ alias: 'keyed', authKind: 'key' });
    expect(r.hosts[2]!.password).toBeUndefined();
    expect(r.needsSecret).toEqual(['keyed', 'nopw']);
  });

  it('跳过不支持的认证方式与缺少字段的条目', () => {
    const r = parseDshSshFile(SSH_FILE);
    expect(r.skipped).toEqual([
      { name: 'weird', reason: '不支持的认证方式：kerberos' },
      { name: '(无别名)', reason: '缺少别名或地址' },
    ]);
  });

  it('文件不是 JSON 或没有 hosts 时给出明确错误', () => {
    expect(() => parseDshSshFile('not json')).toThrow(/JSON/);
    expect(() => parseDshSshFile('{"hosts": 1}')).toThrow(/hosts/);
  });
});

describe('parseDshDatasourceFile', () => {
  it('按引擎映射连接，保留只读、备注、密码', () => {
    const r = parseDshDatasourceFile(DS_FILE);
    expect(r.connections.map((c) => c.engine)).toEqual(['mysql', 'doris', 'postgres']);
    expect(r.connections[0]).toMatchObject({ name: 'order-mysql', engine: 'mysql', port: 3306, database: 'orders', user: 'ro', readOnly: true, notes: '订单库', password: 'pw-mysql' });
    expect(r.connections[2]).toMatchObject({ name: 'meta-pg', engine: 'postgres', readOnly: false, ssl: true });
    expect(r.missingPassword).toEqual(['bi-doris', 'meta-pg']);
  });

  it('暂不支持的引擎与本地文件型数据库会被跳过', () => {
    const r = parseDshDatasourceFile(DS_FILE);
    expect(r.skipped).toEqual([{ name: 'local-sqlite', reason: '暂不支持的引擎：sqlite' }]);
  });

  it('文件不是 JSON 或没有 connections 时给出明确错误', () => {
    expect(() => parseDshDatasourceFile('[')).toThrow(/JSON/);
    expect(() => parseDshDatasourceFile('{}')).toThrow(/connections/);
  });
});

describe('defaultDshPaths', () => {
  it('优先使用自定义 APPDATA 目录，路径分隔符跟随当前系统', () => {
    const appData = join('custom', 'Roaming');
    const p = defaultDshPaths('home', { APPDATA: appData });
    expect(p.ssh).toBe(join(appData, 'dsh-desktop', 'harness', 'dsh-ssh.json'));
    expect(p.datasource).toBe(join(appData, 'dsh-desktop', 'harness', 'dsh-datasource', 'connections.json'));
  });

  it('没有 APPDATA 时使用当前系统的默认用户目录', () => {
    const p = defaultDshPaths('home', {});
    const root = process.platform === 'win32' ? join('home', 'AppData', 'Roaming') : join('home', '.config');
    expect(p.ssh).toBe(join(root, 'dsh-desktop', 'harness', 'dsh-ssh.json'));
    expect(p.datasource).toBe(join(root, 'dsh-desktop', 'harness', 'dsh-datasource', 'connections.json'));
  });
});
