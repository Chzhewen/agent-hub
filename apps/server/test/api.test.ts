import { TOTP } from 'otpauth';
/**
 * 接口集成测试：在进程内启动真实的服务，走 HTTP 调用。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeBindCode, hashPassword, HostKeyStore, openPayload } from '@hub/core';
import { serve } from '@hono/node-server';
import type { DbConnection, Skill, SshHost, SyncBundle, SyncManifest } from '@hub/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { createApp } from '../src/routes.ts';
import { exportDirs } from '../src/exporter.ts';
import { SecretBox } from '../src/secretbox.ts';
import { Store } from '../src/store.ts';

let base = '';
let server: ReturnType<typeof serve>;
let dataDir = '';
let pluginBundlePath = '';
let cookie = '';
let config: ReturnType<typeof loadConfig>;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'hub-api-'));
  config = loadConfig({ HUB_PORT: '9999', HUB_DATA_DIR: dataDir, HUB_ALLOW_LOCAL_IMPORT: '0', HUB_PUBLIC_ENDPOINT: 'http://127.0.0.1:9999' } as NodeJS.ProcessEnv);
  pluginBundlePath = config.pluginBundlePath = join(dataDir, 'fake-plugin', 'server.mjs');
  const db = new Db(join(dataDir, 'hub.db'));
  db.migrate();
  const store = new Store(db, new SecretBox(null, dataDir, () => {}));
  store.ensureAdmin('admin', hashPassword('secret-pass'));
  const app = createApp({ config, store, hostKeys: new HostKeyStore(join(dataDir, 'known_hosts.json')) });
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// 测试里直接按字段取值，不值得为每个响应写类型
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json; text: string }> {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0]!;
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json, text };
}

async function callRaw(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
  return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') };
}

const post = (path: string, body?: unknown) => call('POST', path, body);
const get = (path: string) => call('GET', path);
const put = (path: string, body?: unknown) => call('PUT', path, body);
const del = (path: string, body?: unknown) => call('DELETE', path, body);

/** 目录下的全部文件（含子目录）。 */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe('登录', () => {
  it('未登录时接口一律 401', async () => {
    cookie = '';
    expect((await get('/api/overview')).status).toBe(401);
    // 登录页的提示不需要登录
    expect((await get('/api/auth/login-hint')).body).toEqual({ defaultPasswordInUse: false, adminUser: 'admin' });
  });

  it('密码错误 401，正确后拿到会话', async () => {
    expect((await post('/api/auth/login', { username: 'admin', password: 'wrong' })).status).toBe(401);
    const ok = await post('/api/auth/login', { username: 'admin', password: 'secret-pass' });
    expect(ok.status).toBe(200);
    expect(cookie).toMatch(/^hub_session=/);
    expect((await get('/api/auth/me')).body).toEqual({ username: 'admin', isAdmin: true });
  });

  it('连续失败会被限速', async () => {
    const saved = cookie;
    cookie = '';
    for (let i = 0; i < 5; i++) await post('/api/auth/login', { username: 'not-a-user', password: 'x' });
    const limited = await post('/api/auth/login', { username: 'not-a-user', password: 'secret-pass' });
    expect(limited.status).toBe(429);
    cookie = saved;
  });
});

describe('SSH 主机', () => {
  let host: SshHost;

  it('创建：响应带别名和中文描述，但不带密码', async () => {
    const res = await post('/api/ssh-hosts', {
      alias: 'build',
      host: '10.0.0.10',
      port: 22,
      user: 'deploy',
      authKind: 'password',
      password: 's3cret-pw',
      tags: ['办公网'],
      description: '构建机（中文）',
    });
    expect(res.status).toBe(201);
    host = res.body as SshHost;
    expect(host).toMatchObject({ alias: 'build', host: '10.0.0.10', port: 22, user: 'deploy', authKind: 'password', tags: ['办公网'], description: '构建机（中文）', hasSecret: true, timeoutMs: 15_000, proxyJump: [] });
    expect(res.text).not.toContain('s3cret-pw');
    expect((await get('/api/ssh-hosts')).body).toEqual([host]);
  });

  it('校验失败时给出中文字段说明', async () => {
    const res = await post('/api/ssh-hosts', { alias: 'bad alias!', host: '', user: '' });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain('别名只能包含字母');
    expect(String(res.body.error)).toContain('host：至少 1 个字符');
    const dup = await post('/api/ssh-hosts', { alias: 'build', host: 'x', user: 'u' });
    expect(dup.body.error).toBe('别名 build 已存在');
  });

  it('更新：不传密码则保留，传空串则清除', async () => {
    const kept = (await put(`/api/ssh-hosts/${host.id}`, { alias: 'build', host: '10.0.0.11', port: 2222, user: 'ops', authKind: 'password' })).body as SshHost;
    expect(kept).toMatchObject({ host: '10.0.0.11', port: 2222, hasSecret: true });
    const cleared = (await put(`/api/ssh-hosts/${host.id}`, { alias: 'build', host: '10.0.0.11', port: 2222, user: 'ops', authKind: 'password', password: '' })).body as SshHost;
    expect(cleared.hasSecret).toBe(false);
    await put(`/api/ssh-hosts/${host.id}`, { alias: 'build', host: '10.0.0.11', port: 2222, user: 'ops', authKind: 'password', password: 's3cret-pw' });
  });

  it('测试连接：没有凭证时给出明确提示；连不上时返回失败原因', async () => {
    const noSecret = await put(`/api/ssh-hosts/${host.id}`, { alias: 'build', host: '127.0.0.1', port: 2222, user: 'ops', authKind: 'password', password: '', timeoutMs: 2000 });
    expect((noSecret.body as SshHost).hasSecret).toBe(false);
    const missing = await post(`/api/ssh-hosts/${host.id}/test`);
    expect(missing.body.result).toMatchObject({ ok: false, message: '这台主机还没有填写密码' });
    expect(missing.body.host.lastTest.message).toBe('这台主机还没有填写密码');
    await put(`/api/ssh-hosts/${host.id}`, { alias: 'build', host: '127.0.0.1', port: 2222, user: 'ops', authKind: 'password', password: 'pw', timeoutMs: 2000 });
    const refused = await post(`/api/ssh-hosts/${host.id}/test`);
    expect(refused.status).toBe(200);
    expect(refused.body.result.ok).toBe(false);
    expect(refused.text).not.toContain('"pw"');
  });

  it('不存在的记录返回 404，删除后列表为空', async () => {
    expect((await put('/api/ssh-hosts/ssh_nope', { alias: 'x', host: 'h', user: 'u' })).status).toBe(404);
    expect((await del(`/api/ssh-hosts/${host.id}`)).body).toEqual({ ok: true });
    expect((await get('/api/ssh-hosts')).body).toEqual([]);
  });
});

describe('数据库连接', () => {
  let conn: DbConnection;

  it('创建与更新，响应带名称、不带密码', async () => {
    const res = await post('/api/db-connections', { name: 'bi-doris', engine: 'doris', host: '10.0.0.22', port: 9030, database: 'ads', user: 'ro', password: 'pw-doris', notes: 'BI 库' });
    expect(res.status).toBe(201);
    conn = res.body as DbConnection;
    expect(conn).toMatchObject({ name: 'bi-doris', engine: 'doris', port: 9030, database: 'ads', user: 'ro', readOnly: true, rowLimit: 500, queryTimeoutSec: 30, notes: 'BI 库', hasSecret: true });
    expect(res.text).not.toContain('pw-doris');
    const updated = (await put(`/api/db-connections/${conn.id}`, { name: 'bi-doris', engine: 'doris', host: '10.0.0.22', port: 9030, database: 'ads', user: 'ro', readOnly: false, rowLimit: 100 })).body as DbConnection;
    expect(updated).toMatchObject({ readOnly: false, rowLimit: 100, hasSecret: true });
  });

  it('测试连接连不上时返回失败原因', async () => {
    await put(`/api/db-connections/${conn.id}`, { name: 'bi-doris', engine: 'doris', host: '127.0.0.1', port: 1, database: 'ads', user: 'ro' });
    const res = await post(`/api/db-connections/${conn.id}/test`);
    expect(res.status).toBe(200);
    expect(res.body.result.ok).toBe(false);
    expect(typeof res.body.result.message).toBe('string');
    expect(res.body.result.durationMs).toBeLessThan(6000);
    expect(res.body.connection.lastTest.ok).toBe(false);
  });

  it('不填密码是允许的：平台按空密码去连，不提前拦下', async () => {
    // 清掉已保存的密码后，测试和查询都应该真的去连（这里是连不上的地址），而不是报"还没有填写密码"
    const cleared = (await put(`/api/db-connections/${conn.id}`, { name: 'bi-doris', engine: 'doris', host: '127.0.0.1', port: 1, database: 'ads', user: 'ro', password: '' })).body as DbConnection;
    expect(cleared.hasSecret).toBe(false);
    const tested = await post(`/api/db-connections/${conn.id}/test`);
    expect(tested.status).toBe(200);
    expect(tested.body.result.ok).toBe(false);
    expect(tested.text).not.toContain('还没有填写密码');
    const run = await post(`/api/db-connections/${conn.id}/query`, { sql: 'SELECT 1', limit: 10 });
    expect(run.status).toBe(502);
    expect(run.body.error).not.toContain('还没有填写密码');
  });

  it('没有表结构时预览被拒绝', async () => {
    expect((await get(`/api/db-connections/${conn.id}/schema`)).status).toBe(404);
    expect((await post(`/api/db-connections/${conn.id}/preview`, { schemaName: 'ads', tableName: 't' })).status).toBe(409);
  });

  it('平台上的查询接口只读：写语句被拒绝，连不上时返回原因', async () => {
    const write = await post(`/api/db-connections/${conn.id}/query`, { sql: 'DELETE FROM t' });
    expect(write.status).toBe(400);
    expect(write.body.error).toContain('防护规则拒绝');
    expect((await post(`/api/db-connections/${conn.id}/query`, { sql: 'SELECT 1; DROP TABLE t' })).status).toBe(400);
    const run = await post(`/api/db-connections/${conn.id}/query`, { sql: 'SELECT 1', limit: 10 });
    expect(run.status).toBe(502);
    expect((await post(`/api/db-connections/${conn.id}/query`, { sql: 'SELECT 1', limit: 5000 })).status).toBe(400);
  });

  it('删除', async () => {
    expect((await del(`/api/db-connections/${conn.id}`)).body).toEqual({ ok: true });
    expect((await get('/api/db-connections')).body).toEqual([]);
  });
});

describe('技能与知识', () => {
  it('技能增删改查', async () => {
    const created = await post('/api/skills', { name: 'deploy', description: '发布流程', body: '# Deploy' });
    expect(created.status).toBe(201);
    const skill = created.body as Skill;
    expect(skill).toMatchObject({ name: 'deploy', enabled: true });
    expect((await put(`/api/skills/${skill.id}`, { name: 'deploy', description: '改', body: '# v2', enabled: false })).body).toMatchObject({ description: '改', enabled: false });
    expect((await post('/api/skills', { name: 'Bad_Name', description: 'x', body: 'y' })).status).toBe(400);
    expect((await post('/api/skills', { name: 'deploy', description: 'x', body: 'y' })).body.error).toBe('deploy 已存在');
    expect((await get('/api/skills')).body).toHaveLength(1);
    expect((await del(`/api/skills/${skill.id}`)).body).toEqual({ ok: true });
  });

  it('知识增删改查', async () => {
    const created = await post('/api/knowledge', { name: 'hosts', description: '主机清单', format: 'yaml', content: 'a: 1' });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'hosts', format: 'yaml', enabled: true });
    expect((await post('/api/knowledge', { name: 'x', description: 'd', format: 'xml', content: 'c' })).body.error).toContain('只能是');
    expect((await get('/api/knowledge')).body).toHaveLength(1);
  });
});

async function activate(id: string, bindCode: string) {
  const token = decodeBindCode(bindCode).k;
  const redeem = () => call('POST', '/api/sync/' + id + '/activate', {}, { Authorization: 'Bearer ' + token });
  expect(token).toMatch(/^activate_/);
  const result = await redeem();
  expect(result.status).toBe(200);
  expect((await redeem()).status).toBe(401);
  expect(result.body.syncKey).not.toBe(token);
  return result.body.syncKey as string;
}

describe('设备、导出与同步', () => {
  let deviceId = '';
  let syncKey = '';
  let zipPath = '';
  let manualId = '';

  it('创建设备默认没有授权，也不返回长期凭证', async () => {
    const res = await post('/api/devices', { name: '我的 ZCode', platform: 'zcode' });
    expect(res.status).toBe(201);
    deviceId = res.body.device.id;
    expect(res.body.device).toMatchObject({ sshHostIds: [], dbConnectionIds: [] });
    expect(res.body.device).not.toHaveProperty('sync_key_hash');
    expect(res.body).not.toHaveProperty('syncKey');
  });

  it('插件程序没打包时导出被拒绝并给出提示', async () => {
    const res = await post(`/api/devices/${deviceId}/export`, { syncKey });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('pnpm build');
  });

  it('导出后磁盘上有插件目录、市场清单和 zip；包里只有同步凭证', async () => {
    await mkdir(dirname(pluginBundlePath), { recursive: true });
    await writeFile(pluginBundlePath, '// fake plugin bundle\n');
    const res = await post(`/api/devices/${deviceId}/export`, { syncKey });
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('syncKey');
    expect(res.body.steps[0]).toContain(res.body.dirs.marketDir);
    const config = JSON.parse(readFileSync(join(res.body.dirs.installDir, 'hub.config.json'), 'utf8'));
    expect(config).toMatchObject({ endpoint: 'http://127.0.0.1:9999', deviceId, syncKey: expect.stringMatching(/^activate_/), platform: 'zcode', intervalSec: 300, autoSync: true });
    expect(existsSync(join(res.body.dirs.installDir, '.zcode-plugin/plugin.json'))).toBe(true);
    expect(existsSync(join(res.body.dirs.installDir, 'dist/server.mjs'))).toBe(true);
    expect(JSON.parse(readFileSync(join(res.body.dirs.marketDir, 'marketplace.json'), 'utf8')).plugins[0].name).toBe('agent-hub');
    zipPath = res.body.dirs.zipPath;
    expect(readFileSync(zipPath).subarray(0, 2).toString('latin1')).toBe('PK');

    // 新导出使上一份安装包失效
    const again = await post(`/api/devices/${deviceId}/export`);
    expect(again.status).toBe(200);
    expect(again.body).not.toHaveProperty('syncKey');
    expect((await call('POST', '/api/sync/' + deviceId + '/activate', {}, { Authorization: 'Bearer ' + config.syncKey })).status).toBe(401);

    const download = await callRaw(`/api/devices/${deviceId}/download`);
    expect(download.status).toBe(200);
    expect(download.contentType).toBe('application/zip');
    expect(download.bytes.subarray(0, 2)).toEqual(new Uint8Array([0x50, 0x4b]));
    // zip 和导出目录的结构一致：解压出来的文件夹可以直接添加为插件市场（zip 里的文件名是明文存的）
    expect(Buffer.from(download.bytes).toString('latin1')).toContain('marketplace.json');
    // 自动同步的设备不留留存文件：凭证只随插件配置走
    expect(existsSync(res.body.dirs.keyPath)).toBe(false);
  });

  it.each(['zcode', 'codex', 'dsh', 'workbuddy'] as const)('远程导出 %s 仅提供下载和本机安装步骤', async (platform) => {
    const previous = config.publicEndpoint;
    config.publicEndpoint = 'https://hub.example.test';
    const created = await post('/api/devices', { name: '远程安装', platform });
    const id = created.body.device.id;
    try {
      const res = await post(`/api/devices/${id}/export`, { syncKey: created.body.syncKey });
      expect(res.status).toBe(200);
      expect(res.body.dirs).toBeNull();
      expect(res.body.steps[0]).toContain('下载 ZIP');
      expect(res.body.steps.join('\n')).not.toContain(dataDir);
      if (platform === 'zcode' || platform === 'codex') expect(res.body.steps.join('\n')).toContain('marketplace.json');
      if (platform === 'workbuddy') {
        expect(res.body.steps.join('\n')).toContain('.workbuddy/mcp.json');
        expect(res.body.steps.join('\n')).not.toMatch(/marketplace\.json|cordis\.patch/);
      }
      if (platform === 'zcode') expect(res.body.steps.join('\n')).toContain('agent-hub-' + id.slice(-8));
      expect((await callRaw(`/api/devices/${id}/download`)).status).toBe(200);
      const skill = await callRaw(`/api/devices/${id}/download?format=skill`);
      expect(skill.status).toBe(200);
      expect(Buffer.from(skill.bytes).toString('latin1')).toContain(`install-agent-hub-${platform}/SKILL.md`);
      await post(`/api/devices/${id}/revoke`);
      expect((await callRaw(`/api/devices/${id}/download?format=skill`)).status).toBe(409);
    } finally {
      config.publicEndpoint = previous;
      await del(`/api/devices/${id}`);
    }
  });

  it('没开自动同步的设备：插件包里不带凭证，凭证留在导出目录，可再次查看绑定码', async () => {
    const created = await post('/api/devices', { name: '手动同步', platform: 'codex', autoSync: false, intervalSec: 600 });
    manualId = created.body.device.id;
    const res = await post('/api/devices/' + manualId + '/export');
    const manualKey = decodeBindCode(res.body.bindCode).k;
    expect(res.status).toBe(200);
    expect(res.body.embedded).toBe(false);
    expect(existsSync(join(res.body.dirs.installDir, 'hub.config.json'))).toBe(false);
    expect(existsSync(join(res.body.dirs.installDir, '.codex-plugin/plugin.json'))).toBe(true);
    expect(readFileSync(res.body.dirs.keyPath, 'utf8')).toContain(manualKey);
    expect(res.body.dirs.keyPath.startsWith(join(dataDir, 'device-keys'))).toBe(true);
    // 市场目录是要交给 agent 平台、可能被转发出去的：里面任何一个文件都不能带着凭证
    expect(filesUnder(res.body.dirs.marketDir).filter((file) => readFileSync(file).includes(manualKey))).toEqual([]);
    // zip 的文件目录里没有配置文件
    expect(readFileSync(res.body.dirs.zipPath).toString('latin1')).not.toContain('hub.config.json');
    // 安装步骤里给出绑定码，绑定码带着这台设备的同步设置
    expect(res.body.steps.join('\n')).toContain(res.body.bindCode);
    expect(decodeBindCode(res.body.bindCode)).toMatchObject({ e: 'http://127.0.0.1:9999', d: manualId, k: manualKey, a: false, i: 600 });

    // 再次导出不需要带凭证；绑定码可以再次查看
    expect((await post(`/api/devices/${manualId}/export`)).status).toBe(200);
    const code = await get(`/api/devices/${manualId}/bind-code`);
    expect(code.status).toBe(200);
    expect(decodeBindCode(code.body.bindCode)).toMatchObject({ k: expect.not.stringMatching(manualKey), a: false });
    const bind = await get('/api/devices/' + deviceId + '/bind-code');
    syncKey = await activate(deviceId, bind.body.bindCode);
    expect((await callRaw('/api/devices/' + deviceId + '/download')).status).toBe(409);
    expect((await get('/api/devices/' + deviceId + '/bind-code')).status).toBe(409);
  });

  it('同步清单：凭证不对 401；正确时返回加密信封', async () => {
    expect((await callRaw(`/api/sync/${deviceId}/manifest`)).status).toBe(401);
    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: 'Bearer bad-key' })).status).toBe(401);
    expect((await callRaw('/api/sync/dev_nope/manifest', { Authorization: `Bearer ${syncKey}` })).status).toBe(401);

    const manifest = await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` });
    expect(manifest.status).toBe(200);
    expect(manifest.bytes.subarray(0, 4)).toEqual(new Uint8Array([0x48, 0x55, 0x42, 0x53]));
    expect(openPayload<SyncManifest>('manifest', deviceId, syncKey, manifest.bytes).counts).toEqual({ sshHosts: 0, dbConnections: 0, skills: 0, knowledge: 1 });
  });

  it('同步包不含凭证，默认拒绝访问，授权后仅允许获取对应的连接', async () => {
    const host = (await post('/api/ssh-hosts', { alias: 'build', host: '10.0.0.10', user: 'deploy', password: 'top-secret-ssh' })).body as SshHost;
    const conn = await post('/api/db-connections', { name: 'orders', engine: 'mysql', host: 'db', port: 3306, database: 'orders', user: 'ro', password: 'top-secret-db' });
    const route = '/api/sync/' + deviceId;
    const headers = { Authorization: 'Bearer ' + syncKey };
    const denied = openPayload<SyncBundle>('bundle', deviceId, syncKey, (await callRaw(route + '/bundle', headers)).bytes);
    expect(denied).toMatchObject({ sshHosts: [], dbConnections: [], schemas: {} });
    expect((await call('POST', route + '/target', { kind: 'ssh', id: host.id }, headers)).status).toBe(403);
    const settings = { autoSync: true, intervalSec: 300, dbConnectionIds: [conn.body.id] };
    expect((await put('/api/devices/' + deviceId, { ...settings, sshHostIds: ['other'] })).status).toBe(403);
    expect((await put('/api/devices/' + deviceId, { ...settings, sshHostIds: [host.id] })).status).toBe(200);
    const response = await fetch(base + route + '/target', { method: 'POST', headers, body: JSON.stringify({ kind: 'ssh', id: host.id }) });
    const target = openPayload('target', deviceId, syncKey, new Uint8Array(await response.arrayBuffer()));
    expect(target).toMatchObject({ id: host.id, password: 'top-secret-ssh' });
    const events = await get('/api/security/events');
    expect(events.text).toContain('获取 SSH 连接凭证');
    expect(events.text).not.toContain('top-secret-ssh');
    expect(events.text).not.toContain(syncKey);

    const raw = await callRaw(`/api/sync/${deviceId}/bundle`, { Authorization: `Bearer ${syncKey}` });
    const asText = Buffer.from(raw.bytes).toString('latin1');
    expect(asText).not.toContain('top-secret-ssh');
    expect(asText).not.toContain('top-secret-db');

    const bundle = openPayload<SyncBundle>('bundle', deviceId, syncKey, raw.bytes);
    expect(bundle.sshHosts[0]).toMatchObject({ id: host.id, alias: 'build' });
    expect(bundle.sshHosts[0]).not.toHaveProperty('password');
    expect(bundle.dbConnections[0]).toMatchObject({ name: 'orders' });
    expect(bundle.dbConnections[0]).not.toHaveProperty('password');
    expect(bundle.skills).toEqual([]);
    expect(bundle.schemas).toEqual({});

    // 清单和同步包的版本一致，回执后设备记录到同步时间
    const manifest = openPayload<SyncManifest>('manifest', deviceId, syncKey, (await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` })).bytes);
    expect(manifest.v).toBe(bundle.v);
    const ack = await call('POST', `/api/sync/${deviceId}/ack`, { v: bundle.v, status: 'ok' }, { Authorization: `Bearer ${syncKey}` });
    expect(ack.body).toEqual({ ok: true });
    const device = ((await get('/api/devices')).body as Array<{ id: string; lastSyncAt: number | null; lastVersion: number | null }>).find((d) => d.id === deviceId)!;
    expect(device.lastVersion).toBe(bundle.v);
    expect(device.lastSyncAt).toBeGreaterThan(0);
  });

  it('心跳：插件每回来问清单都刷新，数据没变化时「最近同步」不动', async () => {
    type DeviceTimes = { id: string; lastSyncAt: number | null; lastHeartbeatAt: number | null };
    const deviceOf = async () => ((await get('/api/devices')).body as DeviceTimes[]).find((d) => d.id === deviceId)!;
    const before = await deviceOf();
    // 前面的用例里同步成功过，清单是在回执之前问的
    expect(before.lastHeartbeatAt).toBeLessThanOrEqual(before.lastSyncAt!);

    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` })).status).toBe(200);
    const after = await deviceOf();
    expect(after.lastHeartbeatAt).toBeGreaterThanOrEqual(before.lastSyncAt!);
    expect(after.lastSyncAt).toBe(before.lastSyncAt);
  });

  it('撤销后同步失效；重置凭证后新凭证可用、旧凭证失效', async () => {
    expect((await post(`/api/devices/${deviceId}/revoke`)).body.revokedAt).toBeGreaterThan(0);
    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` })).status).toBe(401);
    expect((await post(`/api/devices/${deviceId}/export`)).status).toBe(409);

    const rotated = await post(`/api/devices/${deviceId}/rotate`);
    expect(rotated.body).not.toHaveProperty('syncKey');
    expect(rotated.body.device.revokedAt).toBeNull();
    expect((await callRaw('/api/sync/' + deviceId + '/manifest', { Authorization: 'Bearer ' + syncKey })).status).toBe(401);
    expect(existsSync(join(dataDir, 'plugins', 'zcode', deviceId, 'agent-hub', 'hub.config.json'))).toBe(false);
    const exported = await post('/api/devices/' + deviceId + '/export');
    const newKey = await activate(deviceId, exported.body.bindCode);
    expect(newKey).not.toBe(syncKey);
    expect((await callRaw('/api/sync/' + deviceId + '/manifest', { Authorization: 'Bearer ' + newKey })).status).toBe(200);
    expect(readFileSync(join(dataDir, 'plugins', 'zcode', deviceId, 'agent-hub', 'hub.config.json'), 'utf8')).not.toContain(newKey);
    syncKey = newKey;
    const manualKeyFile = join(dataDir, 'device-keys', `${manualId}.json`);
    expect(existsSync(manualKeyFile)).toBe(true);
    expect((await post(`/api/devices/${manualId}/rotate`)).status).toBe(200);
    expect(existsSync(manualKeyFile)).toBe(false);
    expect((await get(`/api/devices/${manualId}/bind-code`)).status).toBe(409);
    expect((await get(`/api/devices/dev_nope/bind-code`)).status).toBe(404);
  });

  it('删除设备：记录、导出的插件包一起删除，凭证随之作废，之后哪里都找不到它', async () => {
    const marketDir = exportDirs(dataDir, 'zcode', deviceId).marketDir;
    expect(existsSync(join(marketDir, 'marketplace.json'))).toBe(true);
    const currentKey = syncKey;
    expect((await del('/api/devices/dev_nope')).status).toBe(404);
    expect((await del(`/api/devices/${deviceId}`)).body).toEqual({ ok: true });
    expect(existsSync(marketDir)).toBe(false);
    expect((await get('/api/devices')).body.map((d: { id: string }) => d.id)).not.toContain(deviceId);
    expect((await get(`/api/devices/${deviceId}/bind-code`)).status).toBe(404);
    expect((await post(`/api/devices/${deviceId}/export`)).status).toBe(404);
    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${currentKey}` })).status).toBe(401);
    expect((await del(`/api/devices/${deviceId}`)).status).toBe(404);

    // 手动同步的那台导出过：目录一并清掉
    const manualDir = exportDirs(dataDir, 'codex', manualId).marketDir;
    expect(existsSync(manualDir)).toBe(true);
    expect((await del(`/api/devices/${manualId}`)).status).toBe(200);
    expect(existsSync(manualDir)).toBe(false);
    expect((await get('/api/devices')).body).toEqual([]);
  });

  it('磁盘上的数据库文件里没有明文凭证', () => {
    let text = readFileSync(join(dataDir, 'hub.db')).toString('latin1');
    for (const file of ['hub.db-wal']) {
      if (existsSync(join(dataDir, file))) text += readFileSync(join(dataDir, file)).toString('latin1');
    }
    expect(text).not.toContain('top-secret-ssh');
    expect(text).not.toContain('top-secret-db');
  });
});

describe('导入技能', () => {
  // 数据目录到 beforeAll 才定下来，这两个路径也要到那时再算
  let rootA = '';
  let rootB = '';
  const writeSkill = async (path: string, text: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  let savedRoots: string[] = [];
  let savedImport = false;

  beforeAll(async () => {
    rootA = join(dataDir, 'fake-skills', 'a');
    rootB = join(dataDir, 'fake-skills', 'b');
    // 不扫这台机器上真实的技能目录：根目录清空，只用下面造的两个
    savedRoots = config.skillRoots;
    savedImport = config.allowLocalImport;
    config.skillRoots = [];
    config.allowLocalImport = true;
    await mkdir(join(rootA, 'release-checklist', 'references'), { recursive: true });
    await writeSkill(join(rootA, 'release-checklist', 'SKILL.md'), '---\nname: release-checklist\ndescription: 发版前的检查清单。\n---\n\n# 发版检查\n\n1. 回归\n');
    await writeSkill(join(rootA, 'release-checklist', 'references', 'steps.md'), '# 步骤\n');
    await writeSkill(join(rootA, 'Deploy_Notes', 'SKILL.md'), '---\ndescription: 部署备注。\n---\n\n正文');
    await writeSkill(join(rootA, 'empty-body', 'SKILL.md'), '---\nname: empty-body\ndescription: 没有正文\n---\n');
    // 本平台自己落盘的目录：不列出来，免得导回去
    await writeSkill(join(rootA, 'hub-index', 'SKILL.md'), '---\nname: hub-index\n---\n\n平台自己生成的');
    await writeSkill(join(rootB, 'release-checklist', 'SKILL.md'), '---\nname: release-checklist\n---\n\n另一个根目录里的同名技能');
  });

  afterAll(() => {
    config.skillRoots = savedRoots;
    config.allowLocalImport = savedImport;
  });

  it('关闭本机导入时返回 403', async () => {
    config.allowLocalImport = false;
    try {
      expect((await post('/api/import/skills', { dryRun: true, roots: [rootA] })).status).toBe(403);
    } finally {
      config.allowLocalImport = true;
    }
  });

  it('预览：列出能导入的技能，标出已有的、重名的和有问题的；不写入', async () => {
    const preview = await post('/api/import/skills', { dryRun: true, roots: [rootA, rootB] });
    expect(preview.status).toBe(200);
    expect(preview.body.dryRun).toBe(true);
    expect(preview.body.roots).toEqual([
      { dir: resolve(rootA), exists: true },
      { dir: resolve(rootB), exists: true },
    ]);
    const skills = preview.body.skills as Array<Record<string, unknown>>;
    expect(skills.map((s) => [s.root, s.dirName])).toEqual([
      [resolve(rootA), 'Deploy_Notes'],
      [resolve(rootA), 'empty-body'],
      [resolve(rootA), 'release-checklist'],
      [resolve(rootB), 'release-checklist'],
    ]);
    const [deploy, empty, release, again] = skills;
    expect(release).toMatchObject({
      dir: resolve(rootA, 'release-checklist'),
      name: 'release-checklist',
      suggestedName: 'release-checklist',
      description: '发版前的检查清单。',
      extraFiles: 1,
      extraBytes: Buffer.byteLength('# 步骤\n'),
      exists: false,
    });
    expect(release).not.toHaveProperty('duplicateOf');
    // 预览里不带正文，正文在确认导入时才读
    expect(release).not.toHaveProperty('body');
    // 名称不符合平台规则时给出调整后的名字
    expect(deploy).toMatchObject({ name: 'Deploy_Notes', suggestedName: 'deploy-notes', description: '部署备注。', extraFiles: 0 });
    expect(empty).toMatchObject({ error: 'SKILL.md 没有正文' });
    // 第二个根目录里的同名技能标成重复
    expect(again).toMatchObject({ dir: resolve(rootB, 'release-checklist'), duplicateOf: resolve(rootA, 'release-checklist') });

    expect(((await get('/api/skills')).body as Array<{ name: string }>).map((s) => s.name)).not.toContain('release-checklist');
  });

  it('确认：名称、说明、正文和附属文件一起进来；有问题的和重名的跳过', async () => {
    const preview = await post('/api/import/skills', { dryRun: true, roots: [rootA, rootB] });
    const dirs = (preview.body.skills as Array<{ dir: string }>).map((s) => s.dir);
    const run = await post('/api/import/skills', { dryRun: false, roots: [rootA, rootB], dirs });
    expect(run.status).toBe(200);
    expect(run.body.dryRun).toBe(false);
    // 只导勾选的：没有勾的目录（比如上面被跳过的 hub-index）不会被写进来
    expect(run.body.imported).toEqual([
      { name: 'deploy-notes', dirName: 'Deploy_Notes', fileCount: 0, skippedFiles: 0 },
      { name: 'release-checklist', dirName: 'release-checklist', fileCount: 1, skippedFiles: 0 },
    ]);
    expect(run.body.failed).toEqual([]);
    expect(run.body.skipped).toEqual([
      { dir: resolve(rootA, 'empty-body'), name: 'empty-body', reason: 'SKILL.md 没有正文' },
      { dir: resolve(rootB, 'release-checklist'), name: 'release-checklist', reason: '平台上已有名为 release-checklist 的技能' },
    ]);

    const list = (await get('/api/skills')).body as Array<{ id: string; name: string; files: Array<{ path: string; size: number }> }>;
    expect(list.map((s) => s.name).sort()).toEqual(['deploy-notes', 'release-checklist']);
    // 列表里只给附属文件的路径和大小，不给内容
    const steps = { path: 'references/steps.md', size: Buffer.byteLength('# 步骤\n') };
    expect(list.find((s) => s.name === 'release-checklist')!.files).toEqual([steps]);
    expect(JSON.stringify(list)).not.toContain('# 步骤');

    const releaseId = list.find((s) => s.name === 'release-checklist')!.id;
    const full = await get(`/api/skills/${releaseId}`);
    expect(full.body).toMatchObject({ name: 'release-checklist', description: '发版前的检查清单。', body: '# 发版检查\n\n1. 回归', enabled: true, files: [steps] });
  });

  it('编辑正文时不带附属文件，原来的附属文件保持不变', async () => {
    const list = (await get('/api/skills')).body as Array<{ id: string; name: string; description: string; files: unknown[] }>;
    const release = list.find((s) => s.name === 'release-checklist')!;
    const edited = await put(`/api/skills/${release.id}`, { name: release.name, description: release.description, enabled: true, body: '# 新正文' });
    expect(edited.status).toBe(200);
    expect(edited.body.body).toBe('# 新正文');
    expect(edited.body.files).toEqual(release.files);
  });

  it('同步包里带着附属文件的内容，插件拿到就能落盘', async () => {
    const device = await post('/api/devices', { name: '导入测试', platform: 'zcode', autoSync: true, intervalSec: 300 });
    expect(device.status).toBe(201);
    const exported = await post('/api/devices/' + device.body.device.id + '/export');
    const key = await activate(device.body.device.id, exported.body.bindCode);
    const raw = await callRaw(`/api/sync/${device.body.device.id}/bundle`, { Authorization: `Bearer ${key}` });
    expect(raw.status).toBe(200);
    const bundle = openPayload<SyncBundle>('bundle', device.body.device.id, key, raw.bytes);
    const release = bundle.skills.find((s) => s.name === 'release-checklist')!;
    expect(release.body).toBe('# 新正文');
    expect(release.files).toEqual([{ path: 'references/steps.md', encoding: 'utf8', data: '# 步骤\n' }]);
  });

  it('再导一次：平台上已有的（包括同名的）不会重复导入', async () => {
    const preview = await post('/api/import/skills', { dryRun: true, roots: [rootA, rootB] });
    const skills = preview.body.skills as Array<{ dir: string; exists: boolean }>;
    expect(skills.filter((s) => s.exists).map((s) => s.dir)).toEqual([
      resolve(rootA, 'Deploy_Notes'),
      resolve(rootA, 'release-checklist'),
      resolve(rootB, 'release-checklist'),
    ]);

    const again = await post('/api/import/skills', { dryRun: false, roots: [rootA, rootB], dirs: skills.map((s) => s.dir) });
    expect(again.body.imported).toEqual([]);
    expect(again.body.failed).toEqual([]);
    expect((again.body.skipped as Array<{ name: string; reason: string }>).map((s) => [s.name, s.reason])).toEqual([
      ['Deploy_Notes', '平台上已有名为 deploy-notes 的技能'],
      ['empty-body', 'SKILL.md 没有正文'],
      ['release-checklist', '平台上已有名为 release-checklist 的技能'],
      ['release-checklist', '平台上已有名为 release-checklist 的技能'],
    ]);
  });

  it('清理：删掉导入的技能和测试设备，磁盘上不留东西', async () => {
    for (const skill of (await get('/api/skills')).body as Array<{ id: string }>) await del(`/api/skills/${skill.id}`);
    for (const device of (await get('/api/devices')).body as Array<{ id: string }>) await del(`/api/devices/${device.id}`);
    expect((await get('/api/skills')).body).toEqual([]);
    expect((await get('/api/devices')).body).toEqual([]);
  });
});

describe('其它', () => {
  it('概览给出计数与版本，能力变化后版本递增', async () => {
    const before = (await get('/api/overview')).body as { capabilityVersion: number; sshHosts: number; dshImport: { available: boolean } };
    expect(before.sshHosts).toBe(1);
    expect(before.dshImport.available).toBe(false);
    await post('/api/knowledge', { name: 'another', description: 'd', format: 'markdown', content: '# x' });
    const after = (await get('/api/overview')).body as { capabilityVersion: number; knowledge: number };
    expect(after.capabilityVersion).toBe(before.capabilityVersion + 1);
    expect(after.knowledge).toBe(2);
  });

  it('本机导入被关闭时返回 403', async () => {
    expect((await post('/api/import/dsh', { dryRun: true })).status).toBe(403);
  });

  it('从 DSH 导入：先预览不写入，确认后写入；没密码的标记待补填；重复导入跳过已有条目', async () => {
    // 造一份假的 DSH 文件，不碰本机真实的那份
    const harness = join(dataDir, 'fake-dsh', 'harness');
    await mkdir(join(harness, 'dsh-datasource'), { recursive: true });
    await writeFile(
      join(harness, 'dsh-ssh.json'),
      JSON.stringify({
        version: 1,
        hosts: [
          { alias: 'dsh-build', host: '10.0.0.10', port: 22, user: 'deploy', auth: { kind: 'password', password: 'pw-build' }, tags: ['办公网'], description: '构建机' },
          { alias: 'keyed', host: '10.0.0.12', port: 22, user: 'root', auth: { kind: 'key', keyId: 'k1' }, tags: [] },
        ],
      }),
    );
    await writeFile(
      join(harness, 'dsh-datasource', 'connections.json'),
      JSON.stringify({
        version: 1,
        connections: [
          { id: 'c1', name: 'order-mysql', kind: 'mysql', readOnly: true, host: '10.0.0.21', port: 3306, database: 'orders', user: 'ro', ssl: false, notes: '订单库', password: 'pw-mysql' },
          { id: 'c2', name: 'bi-doris', kind: 'doris', readOnly: true, host: '10.0.0.22', port: 9030, database: 'ads', user: 'ro', ssl: false, notes: '' },
        ],
      }),
    );
    config.allowLocalImport = true;
    config.dshPaths = { ssh: join(harness, 'dsh-ssh.json'), datasource: join(harness, 'dsh-datasource', 'connections.json') };

    const hostsBefore = (await get('/api/ssh-hosts')).body.length;
    const preview = await post('/api/import/dsh', { dryRun: true });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({
      dryRun: true,
      ssh: { found: 2, toImport: ['dsh-build', 'keyed'], needsSecret: ['keyed'] },
      db: { found: 2, toImport: ['order-mysql', 'bi-doris'], missingPassword: ['bi-doris'] },
      imported: { sshHosts: 0, dbConnections: 0 },
    });
    expect((await get('/api/ssh-hosts')).body).toHaveLength(hostsBefore);

    const run = await post('/api/import/dsh', { dryRun: false });
    expect(run.status).toBe(200);
    expect(run.body).toMatchObject({ dryRun: false, imported: { sshHosts: 2, dbConnections: 2 }, failed: [] });
    const hosts = (await get('/api/ssh-hosts')).body as SshHost[];
    expect(hosts.find((h) => h.alias === 'dsh-build')).toMatchObject({ hasSecret: true, tags: ['办公网'], description: '构建机' });
    expect(hosts.find((h) => h.alias === 'keyed')?.hasSecret).toBe(false);
    const conns = (await get('/api/db-connections')).body as DbConnection[];
    expect(conns.find((c) => c.name === 'order-mysql')).toMatchObject({ hasSecret: true, engine: 'mysql' });
    expect(conns.find((c) => c.name === 'bi-doris')?.hasSecret).toBe(false);
    expect(JSON.stringify([hosts, conns])).not.toContain('pw-build');
    expect(JSON.stringify(conns)).not.toContain('pw-mysql');
    expect((await get('/api/overview')).body.dshImport.importedAt).toBeGreaterThan(0);

    // 再导一次：已有的同名条目跳过，不重复写入
    const again = await post('/api/import/dsh', { dryRun: false });
    expect(again.body.imported).toEqual({ sshHosts: 0, dbConnections: 0 });
    expect(again.body.ssh.toImport).toEqual([]);
    expect(again.body.ssh.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'dsh-build', reason: '平台上已有同名主机' })]));
    expect(again.body.db.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'bi-doris', reason: '平台上已有同名连接' })]));
    expect((await get('/api/ssh-hosts')).body).toHaveLength(hostsBefore + 2);

    // 文件读不到时给出原因
    config.dshPaths = { ssh: join(dataDir, 'nope', 'dsh-ssh.json'), datasource: join(dataDir, 'nope', 'connections.json') };
    const missing = await post('/api/import/dsh', { dryRun: true });
    expect(missing.status).toBe(404);
    expect(missing.body.error).toContain('读不到 DSH 的文件');
    config.allowLocalImport = false;
  });

  it('敏感操作验证过期后暂停，只有重新验证密码后才能继续', async () => {
    const writer = new DatabaseSync(join(dataDir, 'hub.db'));
    writer.exec('UPDATE sessions SET verified_at=0');
    writer.close();
    expect((await post('/api/devices', {})).status).toBe(428);
    expect((await post('/api/auth/verify', { password: 'wrong' })).status).toBe(403);
    expect((await post('/api/auth/verify', { password: 'secret-pass' })).status).toBe(200);
    expect((await post('/api/devices', {})).status).toBe(400);
  });

  it('两步验证要求动态码，拒绝重复使用并允许一次恢复', async () => {
    const login = { username: 'admin', password: 'secret-pass' };
    const setup = await post('/api/auth/totp/setup', login);
    expect(setup.status).toBe(200);
    const totp = new TOTP({ secret: setup.body.seed });
    const otp = totp.generate({ timestamp: Date.now() - 30_000 });
    expect((await post('/api/auth/totp/enable', { ...login, otp })).status).toBe(200);
    expect((await get('/api/auth/totp')).body.enabled).toBe(true);
    expect((await post('/api/auth/login', login)).status).toBe(401);
    expect((await post('/api/auth/login', { ...login, otp })).status).toBe(401);
    const fresh = totp.generate();
    expect((await post('/api/auth/login', { ...login, otp: fresh })).status).toBe(200);
    expect((await post('/api/auth/login', { ...login, otp: fresh })).status).toBe(401);
    expect((await post('/api/auth/login', { ...login, otp: setup.body.recovery })).status).toBe(200);
    expect((await get('/api/auth/totp')).body.enabled).toBe(false);
    expect((await post('/api/auth/login', { ...login, otp: setup.body.recovery })).status).toBe(401);
    const events = (await get('/api/security/events')).text;
    expect(events).not.toContain(setup.body.recovery);
    expect(events).not.toContain(setup.body.seed);
  });

  it('退出登录后接口再次 401', async () => {
    expect((await post('/api/auth/logout')).body).toEqual({ ok: true });
    expect((await get('/api/overview')).status).toBe(401);
  });
});

describe('用户管理', () => {
  // 这一组要几个账号轮流登录，不能用上面那个全局的 cookie（它已经退出了）。
  const user = { name: 'zhang.san', password: 'user-pass-1' };
  let adminCookie = '';
  let userCookie = '';
  let userId = '';

  async function loginAs(username: string, password: string) {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, cookie: setCookie ? setCookie.split(';')[0]! : '', body: (await res.json()) as Json };
  }

  async function as(cookie: string, method: string, path: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
  }

  /** 直接看库：这个账号在各个表里还剩几行，它的连接名下的表结构和说明还剩几行。 */
  function rowsOf(accountId: string, connectionId: string) {
    const db = new DatabaseSync(join(dataDir, 'hub.db'), { readOnly: true });
    const count = (sql: string, ...params: string[]) => Number((db.prepare(sql).get(...params) as { n?: number } | undefined)?.n ?? 0);
    const rows: Record<string, number> = { accounts: count('SELECT COUNT(*) AS n FROM accounts WHERE id = ?', accountId) };
    for (const table of ['sessions', 'secrets', 'ssh_hosts', 'db_connections', 'skills', 'knowledge', 'devices']) {
      rows[table] = count(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ?`, accountId);
    }
    rows.childRows =
      count('SELECT COUNT(*) AS n FROM db_schemas WHERE connection_id = ?', connectionId) + count('SELECT COUNT(*) AS n FROM annotations WHERE connection_id = ?', connectionId);
    db.close();
    return rows;
  }

  it('管理员新建用户；重名、弱密码、不合法的用户名都被拒绝', async () => {
    const admin = await loginAs('admin', 'secret-pass');
    expect(admin.status).toBe(200);
    expect(admin.body).toEqual({ username: 'admin', isAdmin: true });
    adminCookie = admin.cookie;
    expect((await as(adminCookie, 'GET', '/api/auth/me')).body).toEqual({ username: 'admin', isAdmin: true });

    const created = await as(adminCookie, 'POST', '/api/users', { username: user.name, password: user.password });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ username: 'zhang.san', isAdmin: false, counts: { sshHosts: 0, dbConnections: 0, skills: 0, knowledge: 0, devices: 0 } });
    userId = created.body.id;

    expect((await as(adminCookie, 'POST', '/api/users', { username: 'zhang.san', password: 'another-pass' })).body.error).toBe('用户名 zhang.san 已存在');
    // 和内置管理员重名也不行
    expect((await as(adminCookie, 'POST', '/api/users', { username: 'admin', password: 'another-pass' })).status).toBe(400);
    expect((await as(adminCookie, 'POST', '/api/users', { username: 'li.si', password: 'short' })).status).toBe(400);
    for (const bad of ['-leading', 'a b', 'x']) {
      expect((await as(adminCookie, 'POST', '/api/users', { username: bad, password: 'another-pass' })).status).toBe(400);
    }
  });

  it('普通用户进不了用户管理，也不能从平台所在机器导入', async () => {
    const login = await loginAs(user.name, user.password);
    expect(login.status).toBe(200);
    expect(login.body).toEqual({ username: 'zhang.san', isAdmin: false });
    userCookie = login.cookie;
    expect((await as(userCookie, 'GET', '/api/auth/me')).body).toEqual({ username: 'zhang.san', isAdmin: false });

    expect((await as(userCookie, 'GET', '/api/users')).status).toBe(403);
    expect((await as(userCookie, 'POST', '/api/users', { username: 'wang.wu', password: 'another-pass' })).status).toBe(403);
    expect((await as(userCookie, 'PUT', `/api/users/${userId}/password`, { newPassword: 'another-pass' })).status).toBe(403);
    expect((await as(userCookie, 'DELETE', `/api/users/${userId}`)).status).toBe(403);
    // 这两个接口读的是平台所在机器上的文件
    const dsh = await as(userCookie, 'POST', '/api/import/dsh', { dryRun: true });
    expect(dsh.status).toBe(403);
    expect(dsh.body.error).toContain('管理员');
    expect((await as(userCookie, 'POST', '/api/import/skills', { dryRun: true, roots: ['C:\\'] })).status).toBe(403);
    // 概览里也不再提示可以从本机导入
    expect((await as(userCookie, 'GET', '/api/overview')).body.dshImport.available).toBe(false);
  });

  it('数据互相隔离：各自只看得到自己的主机，管理员只看得到数量', async () => {
    const mine = await as(userCookie, 'POST', '/api/ssh-hosts', { alias: 'user-a-box', host: '10.9.9.9', user: 'dev', password: 'user-a-secret' });
    expect(mine.status).toBe(201);
    const adminHosts = (await as(adminCookie, 'GET', '/api/ssh-hosts')).body as Array<{ alias: string }>;
    expect(adminHosts.some((h) => h.alias === 'user-a-box')).toBe(false);
    expect(((await as(userCookie, 'GET', '/api/ssh-hosts')).body as Array<{ alias: string }>).map((h) => h.alias)).toEqual(['user-a-box']);

    const listed = (await as(adminCookie, 'GET', '/api/users')).body as Array<{ id: string; username: string; isAdmin: boolean; counts: { sshHosts: number } }>;
    expect(listed.find((u) => u.username === 'admin')).toMatchObject({ isAdmin: true });
    expect(listed.find((u) => u.id === userId)!.counts.sshHosts).toBe(1);
  });

  it('用户可以改自己的密码：旧密码失效，别的设备上的登录被踢下线，正在用的会话保留', async () => {
    const otherDevice = await loginAs(user.name, user.password);
    expect(otherDevice.status).toBe(200);
    expect((await as(userCookie, 'POST', '/api/auth/password', { currentPassword: 'not-my-password', newPassword: 'brand-new-pass' })).status).toBe(400);
    expect((await as(userCookie, 'POST', '/api/auth/password', { currentPassword: user.password, newPassword: 'short' })).status).toBe(400);

    expect((await as(userCookie, 'POST', '/api/auth/password', { currentPassword: user.password, newPassword: 'brand-new-pass' })).status).toBe(200);
    expect((await as(userCookie, 'GET', '/api/auth/me')).status).toBe(200);
    expect((await as(otherDevice.cookie, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await loginAs(user.name, user.password)).status).toBe(401);
    expect((await loginAs(user.name, 'brand-new-pass')).status).toBe(200);
  });

  it('管理员重置密码后，对方的登录全部失效；管理员不能在这里重置自己', async () => {
    expect((await as(adminCookie, 'PUT', `/api/users/${userId}/password`, { newPassword: 'reset-by-admin' })).status).toBe(200);
    expect((await as(userCookie, 'GET', '/api/auth/me')).status).toBe(401);
    expect((await loginAs(user.name, 'reset-by-admin')).status).toBe(200);

    expect((await as(adminCookie, 'PUT', '/api/users/acc_nope/password', { newPassword: 'reset-by-admin' })).status).toBe(404);
    const adminId = ((await as(adminCookie, 'GET', '/api/users')).body as Array<{ id: string; username: string }>).find((u) => u.username === 'admin')!.id;
    expect((await as(adminCookie, 'PUT', `/api/users/${adminId}/password`, { newPassword: 'reset-by-admin' })).status).toBe(400);
  });

  it('删除用户：名下的数据和导出的插件包一起删掉，管理员的不受影响；内置管理员不能删', async () => {
    userCookie = (await loginAs(user.name, 'reset-by-admin')).cookie;
    // 把各类数据凑齐：主机是前面建的，这里补上连接（带采集的表结构和说明）、技能、知识和一台导出过插件的设备
    const conn = await as(userCookie, 'POST', '/api/db-connections', { name: 'user-a-db', engine: 'mysql', host: 'db', port: 3306, database: 'app', user: 'ro', password: 'user-a-db-secret' });
    expect(conn.status).toBe(201);
    expect((await as(userCookie, 'POST', '/api/skills', { name: 'user-a-skill', description: '用户自己的技能', body: '# hi' })).status).toBe(201);
    expect((await as(userCookie, 'POST', '/api/knowledge', { name: 'user-a-notes', description: '用户自己的知识', format: 'markdown', content: 'x' })).status).toBe(201);
    const createdDevice = await as(userCookie, 'POST', '/api/devices', { name: 'A 的插件', platform: 'zcode', autoSync: true, intervalSec: 300 });
    const deviceId = createdDevice.body.device.id as string;
    const exported = await as(userCookie, 'POST', '/api/devices/' + deviceId + '/export');
    expect(exported.status).toBe(200);
    const syncKey = await activate(deviceId, exported.body.bindCode);
    expect((await as(adminCookie, 'GET', `/api/devices/${deviceId}/download?format=skill`)).status).toBe(404);
    const marketDir = join(dataDir, 'plugins', 'zcode', deviceId);
    expect(existsSync(marketDir)).toBe(true);
    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` })).status).toBe(200);
    // 采集表结构要连真实的库，这里直接往库里各写一行
    const writer = new DatabaseSync(join(dataDir, 'hub.db'));
    writer.prepare('INSERT INTO db_schemas (connection_id, json, collected_at) VALUES (?, ?, ?)').run(conn.body.id, '{}', 1);
    writer.prepare('INSERT INTO annotations (connection_id, schema_name, table_name, column_name, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(conn.body.id, 'public', 'orders', 'id', '主键', 1);
    writer.close();

    const users = (await as(adminCookie, 'GET', '/api/users')).body as Array<{ id: string; username: string; isAdmin: boolean; counts: { sshHosts: number; dbConnections: number; skills: number; knowledge: number; devices: number } }>;
    expect(users.find((u) => u.id === userId)).toMatchObject({ isAdmin: false, counts: { sshHosts: 1, dbConnections: 1, skills: 1, knowledge: 1, devices: 1 } });
    const adminId = users.find((u) => u.username === 'admin')!.id;
    const adminHostsBefore = (await as(adminCookie, 'GET', '/api/ssh-hosts')).body.length;

    expect((await as(adminCookie, 'DELETE', `/api/users/${adminId}`)).status).toBe(400);
    expect((await as(adminCookie, 'DELETE', '/api/users/acc_nope')).status).toBe(404);
    expect((await as(adminCookie, 'DELETE', `/api/users/${userId}`)).body).toEqual({ ok: true });

    // 各个表里都没有这个账号了，插件包也没了；他的插件同步不了，会话也失效了
    expect(rowsOf(userId, conn.body.id)).toEqual({ accounts: 0, sessions: 0, secrets: 0, ssh_hosts: 0, db_connections: 0, skills: 0, knowledge: 0, devices: 0, childRows: 0 });
    expect(existsSync(marketDir)).toBe(false);
    expect(existsSync(join(dataDir, 'device-keys', `${deviceId}.json`))).toBe(false);
    expect((await callRaw(`/api/sync/${deviceId}/manifest`, { Authorization: `Bearer ${syncKey}` })).status).toBe(401);
    expect((await as(userCookie, 'GET', '/api/auth/me')).status).toBe(401);
    // 管理员自己的数据和会话不受影响
    expect((await as(adminCookie, 'GET', '/api/auth/me')).status).toBe(200);
    expect((await as(adminCookie, 'GET', '/api/ssh-hosts')).body).toHaveLength(adminHostsBefore);
    expect(rowsOf(adminId, 'none').accounts).toBe(1);
  });
});
