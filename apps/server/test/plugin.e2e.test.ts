/**
 * 插件端到端测试：进程内启动真实平台 → 配置主机 / 连接 / 技能 / 知识 → 导出插件 →
 * 用 node 运行打包产物（MCP stdio）→ 通过 MCP 客户端调用工具，操作测试用的 SSH 和 PostgreSQL 服务。
 * 平台、打包、传输、同步、工具整条链路都是真的，只有 SSH 和数据库换成了本机起的测试服务。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { hashPassword, HostKeyStore } from '@hub/core';
import { serve } from '@hono/node-server';
import type { DbConnection, Device, Skill } from '@hub/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startTestSshServer, type TestSshServer } from '../../../packages/core/test/support/ssh-test-server.ts';
import { buildPlugin } from '../../../packages/plugin/build.mjs';
import { HubRuntime } from '../../../packages/plugin/src/runtime.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { Db } from '../src/db.ts';
import { createApp } from '../src/routes.ts';
import { SecretBox } from '../src/secretbox.ts';
import { Store } from '../src/store.ts';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });

// 测试里直接按字段取值，不值得为每个响应写类型
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface ToolReply {
  isError: boolean;
  text: string;
  json: Json;
}

/** 一个正在运行的插件进程（打包产物）加上连着它的 MCP 客户端。 */
class PluginProcess {
  readonly client: Client;
  readonly entry: string;
  stderr = '';
  private readonly transport: StdioClientTransport;

  private constructor(client: Client, transport: StdioClientTransport, entry: string) {
    this.client = client;
    this.transport = transport;
    this.entry = entry;
  }

  static async start(entry: string, home: string, platform: string): Promise<PluginProcess> {
    const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env: childEnv(home, platform), stderr: 'pipe' });
    const proc = new PluginProcess(new Client({ name: 'hub-e2e', version: '0.0.0' }), transport, entry);
    transport.stderr?.on('data', (chunk: Buffer) => {
      proc.stderr += chunk.toString();
    });
    await proc.client.connect(transport);
    return proc;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
    const result = (await this.client.callTool({ name, arguments: args })) as { content?: unknown; isError?: boolean };
    const blocks = Array.isArray(result.content) ? (result.content as Array<{ type: string; text?: string }>) : [];
    const text = blocks.map((block) => (block.type === 'text' ? (block.text ?? '') : `[${block.type}]`)).join('\n');
    let json: Json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { isError: result.isError === true, text, json };
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

/** 插件进程的环境：换掉用户目录免得碰真实配置；Windows 下再补几个系统变量。 */
function childEnv(home: string, platform: string): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment(), HUB_HOME: home, HUB_PLATFORM: platform };
  for (const name of ['systemroot', 'comspec', 'pathext', 'windir']) {
    const value = process.env[name];
    if (value !== undefined) env[name.toUpperCase()] = value;
  }
  return env;
}

/** 命令行要用异步方式跑：同步执行会卡住本进程的事件循环，而平台就跑在这个进程里。 */
function cli(entry: string, home: string, ...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { env: childEnv(home, 'zcode') });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('error', reject);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

let workDir = '';
let bundle = '';
let homeA = '';
let homeB = '';
let server: ReturnType<typeof serve>;
let config: Config;
let ssh: TestSshServer;
let pglite: PGlite;
let pgServer: PGLiteSocketServer;
let pgPort = 0;
let base = '';
let cookie = '';
let device: Device;
let installEntry = '';
let proc: PluginProcess;
let skill: Skill;

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0]!;
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json, text };
}

const post = (path: string, body?: unknown) => call('POST', path, body);
const get = (path: string) => call('GET', path);
const put = (path: string, body?: unknown) => call('PUT', path, body);

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'hub-e2e-'));
  homeA = join(workDir, 'home-a');
  homeB = join(workDir, 'home-b');

  // 测试用的 PostgreSQL（真实 TCP，pg 驱动可连）和 SSH 服务
  pglite = await PGlite.create();
  await pglite.exec(`
    create table users (
      id serial primary key,
      email text not null unique,
      phone text,
      created_at timestamptz default now()
    );
    create table orders (
      id serial primary key,
      user_id int not null references users(id),
      amount numeric(12,2) not null,
      status text not null,
      remark text
    );
    comment on table orders is '订单主表';
    comment on column orders.amount is '订单金额，单位元';
    insert into users (email, phone) values ('a@example.com', '13800000001'), ('b@example.com', '13800000002');
    insert into orders (user_id, amount, status, remark) values
      (1, 10.50, 'paid', null),
      (1, 20.00, 'pending', '加急'),
      (2, 99.99, 'paid', null);
  `);
  pgServer = new PGLiteSocketServer({ db: pglite, port: 0, host: '127.0.0.1', maxConnections: 4 });
  const listening = new Promise<{ port: number }>((resolve) => pgServer.addEventListener('listening', (event) => resolve((event as CustomEvent<{ port: number }>).detail)));
  await pgServer.start();
  pgPort = (await listening).port;
  ssh = await startTestSshServer();

  // 真实的平台；打包产物放在和真实插件包一样的目录层级里（<插件根>/dist/server.mjs）
  bundle = await buildPlugin({ outfile: join(workDir, 'bundle', 'dist', 'server.mjs'), logLevel: 'silent' });
  const dataDir = join(workDir, 'data');
  config = loadConfig({ HUB_PORT: '9999', HUB_DATA_DIR: dataDir, HUB_ALLOW_LOCAL_IMPORT: '0', HUB_PUBLIC_ENDPOINT: 'http://127.0.0.1:1' } as NodeJS.ProcessEnv);
  config.pluginBundlePath = bundle;
  const db = new Db(join(dataDir, 'hub.db'));
  db.migrate();
  const store = new Store(db, new SecretBox(null, dataDir, () => {}));
  store.ensureAdmin('admin', hashPassword('secret-pass'));
  const app = createApp({ config, store, hostKeys: new HostKeyStore(join(dataDir, 'known_hosts.json')) });
  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.on('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.publicEndpoint = base;

  // 在平台上配好能力
  expect((await post('/api/auth/login', { username: 'admin', password: 'secret-pass' })).status).toBe(200);
  const hostRes = await post('/api/ssh-hosts', {
    alias: 'build',
    host: '127.0.0.1',
    port: ssh.port,
    user: ssh.user,
    authKind: 'password',
    password: ssh.password,
    tags: ['办公网'],
    description: '构建机（测试）',
  });
  expect(hostRes.status).toBe(201);

  const connRes = await post('/api/db-connections', {
    name: 'orders',
    engine: 'postgres',
    host: '127.0.0.1',
    port: pgPort,
    database: 'postgres',
    user: 'postgres',
    password: 'postgres',
    readOnly: true,
    rowLimit: 2,
    redactColumns: ['phone'],
    notes: '订单库（测试）',
  });
  expect(connRes.status).toBe(201);
  const conn = connRes.body as DbConnection;
  const collected = await post(`/api/db-connections/${conn.id}/collect`);
  expect(collected.status, collected.text).toBe(200);
  expect(collected.body.tables.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['users', 'orders']));
  const annotated = await put(`/api/db-connections/${conn.id}/annotations`, { schemaName: 'public', tableName: 'orders', note: '业务说明：订单主表，按 status 过滤' });
  expect(annotated.status).toBe(200);
  const columnNote = await put(`/api/db-connections/${conn.id}/annotations`, {
    schemaName: 'public',
    tableName: 'orders',
    columnName: 'amount',
    note: '金额单位：元',
  });
  expect(columnNote.status).toBe(200);

  const skillRes = await post('/api/skills', {
    name: 'release-checklist',
    description: '发版前的检查清单。需要上线或回滚时使用。',
    body: '# 发版检查\n\n1. 跑一遍回归\n2. 准备好回滚脚本，步骤见 references/steps.md\n',
    // 附属文件：一个文本、一个二进制（base64）
    files: [
      { path: 'references/steps.md', encoding: 'utf8', data: '# 回滚步骤\n\n1. 回滚脚本\n' },
      { path: 'assets/logo.bin', encoding: 'base64', data: Buffer.from([0x89, 0x50, 0x00, 0x4e]).toString('base64') },
    ],
  });
  expect(skillRes.status).toBe(201);
  skill = skillRes.body as Skill;
  const knowledgeRes = await post('/api/knowledge', {
    name: 'env-ports',
    description: '各环境的服务端口',
    format: 'yaml',
    content: 'prod:\n  web: 80\n  db: 5432\n',
  });
  expect(knowledgeRes.status).toBe(201);

  // 建设备并导出插件包（带上同步配置）
  const deviceRes = await post('/api/devices', { name: '测试机', sshHostIds: [hostRes.body.id], dbConnectionIds: null, platform: 'zcode', intervalSec: 300, autoSync: true });
  expect(deviceRes.status).toBe(201);
  device = deviceRes.body.device as Device;
  const exported = await post(`/api/devices/${device.id}/export`, { syncKey: deviceRes.body.syncKey });
  expect(exported.status).toBe(200);
  installEntry = join(exported.body.dirs.installDir, 'dist', 'server.mjs');
  expect(existsSync(installEntry)).toBe(true);

  // 启动插件：按 ZCode 加载插件的方式（node 运行打包产物，stdio）
  proc = await PluginProcess.start(installEntry, homeA, 'zcode');
});

afterAll(async () => {
  await proc?.close().catch(() => undefined);
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await pgServer?.stop().catch(() => undefined);
  await pglite?.close().catch(() => undefined);
  await ssh?.close();
  if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

const toolNames = [
  'hub_list',
  'hub_get',
  'hub_search',
  'hub_sync',
  'hub_status',
  'hub_bind',
  'hub_config',
  'ssh_hosts',
  'ssh_exec',
  'ssh_transfer',
  'db_list',
  'db_schema',
  'db_query',
  'db_exec',
];

describe('插件端到端', () => {
  it('WorkBuddy 独立启动 MCP，在自己的技能目录同步能力和附件', async () => {
    const home = join(workDir, 'WorkBuddy 用户');
    const created = await post('/api/devices', { name: '测试 WorkBuddy', sshHostIds: null, platform: 'workbuddy' });
    const id = created.body.device.id;
    const exported = await post(`/api/devices/${id}/export`, { syncKey: created.body.syncKey });
    const entry = join(exported.body.dirs.installDir, 'dist', 'server.mjs');
    const wb = await PluginProcess.start(entry, home, 'workbuddy');
    try {
      const dir = join(home, '.workbuddy', 'skills');
      expect((await wb.call('hub_status')).json).toMatchObject({ platform: 'workbuddy', deviceId: id, skillsDir: dir, lastError: null });
      expect((await wb.client.listTools()).tools.map((t) => t.name).sort()).toEqual([...toolNames].sort());
      expect((await wb.call('hub_list')).json.sshHosts[0].alias).toBe('build');
      expect(readFileSync(join(dir, 'hub-guide', 'SKILL.md'), 'utf8')).toContain('name: hub-guide');
      expect(existsSync(join(dir, 'hub-index', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(dir, 'hub-release-checklist', 'references', 'steps.md'))).toBe(true);
      expect(existsSync(join(home, '.zcode'))).toBe(false);
    } finally {
      await wb.close();
      await call('DELETE', `/api/devices/${id}`);
    }
  });

  it('工具清单齐全，标注了哪些工具只读', async () => {
    const { tools } = await proc.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...toolNames].sort());
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('db_query')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('db_exec')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('ssh_exec')?.annotations?.destructiveHint).toBe(true);
    expect(byName.get('ssh_exec')?.inputSchema.required).toEqual(['host', 'command']);
    // 平台按只读标注决定要不要弹确认：会写东西的工具（哪怕只是改本机设置）都不能标成只读
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(readOnly).toEqual(['db_list', 'db_query', 'db_schema', 'hub_get', 'hub_list', 'hub_search', 'hub_status', 'ssh_hosts']);
    expect(byName.get('hub_config')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.get('hub_sync')?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it('启动后自动同步：状态、能力清单、技能与知识内容都对得上平台', async () => {
    const status = await proc.call('hub_status');
    expect(status.isError).toBe(false);
    expect(status.json).toMatchObject({ endpoint: base, deviceId: device.id, platform: 'zcode', autoSync: true, intervalSec: 300, lastError: null });
    expect(status.json.counts).toEqual({ sshHosts: 1, dbConnections: 1, skills: 1, knowledge: 1 });

    const list = await proc.call('hub_list');
    expect(list.isError).toBe(false);
    expect(list.json.sshHosts).toEqual([{ alias: 'build', host: '127.0.0.1', port: ssh.port, user: ssh.user, tags: ['办公网'], description: '构建机（测试）' }]);
    expect(list.json.dbConnections).toEqual([{ name: 'orders', engine: 'postgres', database: 'postgres', mode: '只读', tables: 2, notes: '订单库（测试）' }]);
    expect(list.json.skills).toEqual([{ id: skill.id, name: 'release-checklist', description: '发版前的检查清单。需要上线或回滚时使用。', dir: 'hub-release-checklist' }]);
    expect(list.json.knowledge[0]).toMatchObject({ name: 'env-ports', format: 'yaml', dir: 'hub-ref-env-ports' });

    // 工具输出里不能出现凭证
    for (const reply of [status, list]) expect(reply.text).not.toContain(ssh.password);

    const got = await proc.call('hub_get', { id: skill.id });
    expect(got.json).toMatchObject({ type: 'skill', name: 'release-checklist' });
    expect(got.json.body).toContain('回滚脚本');
    // 带附属文件的技能：告诉 agent 有哪些文件、放在哪个目录
    expect(got.json.files).toEqual(['references/steps.md', 'assets/logo.bin']);
    expect(got.json.filesDir).toBe(join(homeA, '.zcode', 'skills', 'hub-release-checklist'));
    // 不带附属文件的技能（知识）没有这两个字段
    expect((await proc.call('hub_get', { id: 'env-ports' })).json).not.toHaveProperty('files');
    const byAlias = await proc.call('hub_get', { id: 'build' });
    expect(byAlias.json).toMatchObject({ type: 'sshHost', alias: 'build', port: ssh.port });
    expect(byAlias.text).not.toContain(ssh.password);

    const search = await proc.call('hub_search', { query: '回滚' });
    expect(search.json.hits).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'skill', name: 'release-checklist' })]));
    expect((await proc.call('hub_search', { query: '不存在的词' })).isError).toBe(true);
  });

  it('能力作为技能落盘到平台对应的技能目录', async () => {
    const skillsDir = join(homeA, '.zcode', 'skills');
    const index = readFileSync(join(skillsDir, 'hub-index', 'SKILL.md'), 'utf8');
    expect(index).toContain('name: hub-index');
    expect(index).toContain('| build | 127.0.0.1');
    // 引擎写正式名称，不写内部标识
    expect(index).toContain('| orders | PostgreSQL |');
    expect(index).toContain('| hub-release-checklist | release-checklist |');
    expect(index).not.toContain(ssh.password);
    const knowledge = readFileSync(join(skillsDir, 'hub-ref-env-ports', 'SKILL.md'), 'utf8');
    expect(knowledge).toContain('```yaml');
    expect(knowledge).toContain('db: 5432');
    expect(readFileSync(join(skillsDir, 'hub-release-checklist', 'SKILL.md'), 'utf8')).toContain('跑一遍回归');
    // 附属文件原样落盘：文本是 UTF-8，二进制一个字节不差
    const skillDir = join(skillsDir, 'hub-release-checklist');
    expect(readFileSync(join(skillDir, 'references', 'steps.md'), 'utf8')).toBe('# 回滚步骤\n\n1. 回滚脚本\n');
    expect([...readFileSync(join(skillDir, 'assets', 'logo.bin'))]).toEqual([0x89, 0x50, 0x00, 0x4e]);
  });

  it('SSH：列主机、执行命令、传输文件；别名写错时给出可用别名', async () => {
    const hosts = await proc.call('ssh_hosts');
    expect(hosts.json.count).toBe(1);

    const exec = await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' });
    expect(exec.isError).toBe(false);
    expect(exec.text).toContain('退出码：0');
    expect(exec.text).toContain('hub-ok');
    expect(exec.text).not.toContain(ssh.password);

    const unknown = await proc.call('ssh_exec', { host: 'nobody', command: 'ls' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('可用的主机别名：build');

    const local = join(workDir, 'upload.txt');
    const back = join(workDir, 'download.txt');
    await writeFile(local, '来自插件的上传\n', 'utf8');
    const upload = await proc.call('ssh_transfer', { host: 'build', direction: 'upload', local_path: local, remote_path: '/remote/e2e.txt' });
    expect(upload.isError).toBe(false);
    expect(ssh.files.get('/remote/e2e.txt')?.toString('utf8')).toBe('来自插件的上传\n');
    const download = await proc.call('ssh_transfer', { host: 'build', direction: 'download', local_path: back, remote_path: '/remote/e2e.txt' });
    expect(download.isError).toBe(false);
    expect(readFileSync(back, 'utf8')).toBe('来自插件的上传\n');

    // 每次操作都留了审计记录
    const audit = readFileSync(join(homeA, '.agent-hub', device.id, 'audit.jsonl'), 'utf8');
    expect(audit).toContain('"tool":"ssh_exec"');
    expect(audit).toContain('"tool":"ssh_transfer"');
    expect(audit).not.toContain(ssh.password);
  });

  it('数据库：列表、带业务说明的表结构、自动补 LIMIT、脱敏、同名列不丢', async () => {
    const list = await proc.call('db_list');
    expect(list.json).toEqual({ count: 1, connections: [{ name: 'orders', engine: 'postgres', database: 'postgres', mode: '只读', tables: 2, notes: '订单库（测试）' }] });

    const tables = await proc.call('db_schema', { connection: 'orders' });
    expect(tables.json.tableCount).toBe(2);
    expect(tables.json.tables).toEqual(expect.arrayContaining([expect.objectContaining({ schema: 'public', name: 'orders', note: '业务说明：订单主表，按 status 过滤' })]));

    const detail = await proc.call('db_schema', { connection: 'orders', table: 'orders' });
    expect(detail.json.note).toBe('业务说明：订单主表，按 status 过滤');
    expect(detail.json.columns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'id', type: 'integer', key: 'PRI', nullable: false }),
        expect.objectContaining({ name: 'amount', type: 'numeric(12,2)', note: '金额单位：元', comment: '订单金额，单位元' }),
      ]),
    );
    expect(detail.json.foreignKeys[0]).toMatchObject({ columns: ['user_id'], refTable: 'users' });

    const missing = await proc.call('db_schema', { connection: 'orders', table: 'order' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('相近的表：public.orders');

    // rowLimit = 2：没有 LIMIT 的查询自动补上，并说明结果不全
    const limited = await proc.call('db_query', { connection: 'orders', sql: 'SELECT * FROM orders ORDER BY id' });
    expect(limited.isError).toBe(false);
    expect(limited.json.sql).toMatch(/LIMIT 2$/i);
    expect(limited.json.rowCount).toBe(2);
    expect(limited.json.truncated).toBe(true);
    expect(limited.json.note).toContain('LIMIT');
    expect(limited.json.rows[0]).toEqual({ id: 1, user_id: 1, amount: '10.50', status: 'paid', remark: null });

    // 脱敏列
    const redacted = await proc.call('db_query', { connection: 'orders', sql: 'SELECT email, phone FROM users ORDER BY id LIMIT 5' });
    expect(redacted.json.redacted).toEqual(['phone']);
    expect(redacted.json.rows[0]).toEqual({ email: 'a@example.com', phone: '[REDACTED]' });

    // 同名列各自保留
    const joined = await proc.call('db_query', { connection: 'orders', sql: 'SELECT o.id, u.id AS id FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id LIMIT 5' });
    expect(joined.json.rows[0]).toEqual({ id: 1, id_2: 1 });
  });

  it('数据库：防护规则和只读模式挡住写入，语句不合规时连都不连', async () => {
    const write = await proc.call('db_query', { connection: 'orders', sql: "DELETE FROM orders WHERE id = 1" });
    expect(write.isError).toBe(true);
    expect(write.text).toContain('语句被防护规则拒绝');

    const multi = await proc.call('db_query', { connection: 'orders', sql: 'SELECT 1; DROP TABLE orders' });
    expect(multi.isError).toBe(true);
    expect(multi.text).toContain('语句被防护规则拒绝');

    // 语句本身合规，但连接是只读的：db_exec 不执行
    const insert = await proc.call('db_exec', { connection: 'orders', sql: "INSERT INTO orders (user_id, amount, status) VALUES (1, 1, 'paid')" });
    expect(insert.isError).toBe(true);
    expect(insert.text).toContain('只读');
    expect(await pglite.query('SELECT count(*)::int AS n FROM orders')).toMatchObject({ rows: [{ n: 3 }] });

    const unknown = await proc.call('db_query', { connection: 'nobody', sql: 'SELECT 1' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('可用的连接名：orders');

    // 就算语句校验被绕过，会话本身也是只读的
    const sessionReadOnly = await proc.call('db_query', {
      connection: 'orders',
      sql: 'SELECT current_setting(\'transaction_read_only\') AS ro',
    });
    expect(sessionReadOnly.json.rows[0]).toEqual({ ro: 'on' });
  });

  it('没有密码的连接按空密码连接（比如内网不设密码的 Doris），平台和插件都不提前拦', async () => {
    const created = await post('/api/db-connections', { name: 'nopass', engine: 'postgres', host: '127.0.0.1', port: pgPort, database: 'postgres', user: 'postgres', notes: '免密连接（测试）' });
    expect(created.status, created.text).toBe(201);
    expect(created.body.hasSecret).toBe(false);
    try {
      // 平台自己测试：直接去连
      const tested = await post(`/api/db-connections/${created.body.id}/test`);
      expect(tested.status, tested.text).toBe(200);
      expect(tested.body.result.ok).toBe(true);

      // 插件：同步包里这条连接没有 password 字段，照样能查（count(*) 在 PostgreSQL 里是 bigint，驱动按字符串返回）
      await proc.call('hub_sync');
      const queried = await proc.call('db_query', { connection: 'nopass', sql: 'SELECT count(*) AS n FROM orders' });
      expect(queried.isError, queried.text).toBe(false);
      expect(queried.json.rows[0]).toEqual({ n: '3' });
    } finally {
      // 删掉这条连接并同步回去，后面的用例仍然只看到原来的数据（断言失败也要收尾）
      await call('DELETE', `/api/db-connections/${created.body.id}`);
      await proc.call('hub_sync');
    }
    expect((await proc.call('db_list')).json.count).toBe(1);
  });

  it('平台上改了能力后，手动同步拿到新版本；平台记录到这次同步', async () => {
    const before = (await proc.call('hub_status')).json.version;
    const updated = await put(`/api/skills/${skill.id}`, {
      name: 'release-checklist',
      description: '发版前的检查清单。需要上线或回滚时使用。',
      body: '# 发版检查\n\n1. 跑一遍回归\n2. 准备好回滚脚本\n3. 通知值班同学\n',
    });
    expect(updated.status).toBe(200);

    const synced = await proc.call('hub_sync');
    expect(synced.isError).toBe(false);
    expect(synced.text).toContain('同步完成');

    const got = await proc.call('hub_get', { id: skill.id });
    expect(got.json.body).toContain('通知值班同学');
    const status = await proc.call('hub_status');
    expect(status.json.version).toBe(before + 1);
    // 技能目录也跟着更新
    expect(readFileSync(join(homeA, '.zcode', 'skills', 'hub-release-checklist', 'SKILL.md'), 'utf8')).toContain('通知值班同学');
    // 这次更新没带附属文件：平台上原来的附属文件保留，目录重建后它们还在
    expect(readFileSync(join(homeA, '.zcode', 'skills', 'hub-release-checklist', 'references', 'steps.md'), 'utf8')).toContain('回滚脚本');

    const again = await proc.call('hub_sync');
    expect(again.text).toContain('与本机一致');

    const devices = (await get('/api/devices')).body as Device[];
    expect(devices[0]).toMatchObject({ id: device.id, lastVersion: before + 1 });
    expect(devices[0]!.lastSyncAt).toBeGreaterThan(0);
    // 刚才那次是"版本一致"的同步：没有新数据，但心跳照常刷新
    expect(devices[0]!.lastHeartbeatAt).toBeGreaterThanOrEqual(devices[0]!.lastSyncAt!);
  });

  it('同步间隔可以在插件里改，重新启动后仍然有效', async () => {
    const changed = await proc.call('hub_config', { interval_sec: 120, auto_sync: true });
    expect(changed.isError).toBe(false);
    expect(changed.json).toMatchObject({ autoSync: true, intervalSec: 120 });
    expect(changed.json.savedTo).toBe(join(homeA, '.agent-hub', device.id, 'settings.json'));

    await proc.close();
    proc = await PluginProcess.start(installEntry, homeA, 'zcode');
    const status = await proc.call('hub_status');
    expect(status.json).toMatchObject({ intervalSec: 120, autoSync: true });
    expect(status.json.counts).toEqual({ sshHosts: 1, dbConnections: 1, skills: 1, knowledge: 1 });
    // 重新启动后用的是缓存，技能不重复落盘也算已同步
    expect(status.json.lastError).toBeNull();

    const invalid = await proc.call('hub_config', { interval_sec: 5 });
    expect(invalid.isError).toBe(true);
  });

  it('主机指纹变了就拒绝连接；命令行清除后不用重启插件', async () => {
    await proc.close();
    // 模拟主机换了密钥：把这台设备记录的指纹改成别的值
    const knownHosts = join(homeA, '.agent-hub', device.id, 'known_hosts.json');
    expect(JSON.parse(readFileSync(knownHosts, 'utf8'))).toEqual({ [`127.0.0.1:${ssh.port}`]: ssh.fingerprint });
    await new HostKeyStore(knownHosts).pin('127.0.0.1', ssh.port, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    proc = await PluginProcess.start(installEntry, homeA, 'zcode');

    const rejected = await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain('主机指纹与已记录的不一致');
    expect(rejected.text).toContain(`hostkeys forget 127.0.0.1 ${ssh.port}`);

    const listed = await cli(installEntry, homeA, 'hostkeys');
    expect(listed.status, listed.stdout + listed.stderr).toBe(0);
    expect(listed.stdout).toContain(`127.0.0.1:${ssh.port}`);

    const forgot = await cli(installEntry, homeA, 'hostkeys', 'forget', '127.0.0.1', String(ssh.port));
    expect(forgot.status, forgot.stdout + forgot.stderr).toBe(0);
    expect(forgot.stdout).toContain('已清除');

    // 插件进程没有重启：它会在下次连接时重新读指纹文件
    const ok = await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' });
    expect(ok.isError).toBe(false);
    expect(ok.text).toContain('hub-ok');
    expect(JSON.parse(readFileSync(knownHosts, 'utf8'))).toEqual({ [`127.0.0.1:${ssh.port}`]: ssh.fingerprint });
  });

  it('导出时没带同步配置的插件：引导用户绑定，用绑定码后可用', async () => {
    // 直接运行打包产物：插件目录里没有 hub.config.json，用户目录也是空的
    const manual = await post('/api/devices', { name: '手动安装', platform: 'codex', autoSync: false, sshHostIds: null });
    const manualId = manual.body.device.id;
    const bindCode = (await post('/api/devices/' + manualId + '/export')).body.bindCode;
    const late = await PluginProcess.start(bundle, homeB, 'codex');
    try {
      const unbound = await late.call('hub_list');
      expect(unbound.isError).toBe(true);
      expect(unbound.text).toContain('还没有绑定平台');

      const bound = await late.call('hub_bind', { bind_code: bindCode });
      expect(bound.isError).toBe(false);
      expect(bound.text).toContain('绑定成功');

      const list = await late.call('hub_list');
      expect(list.json.sshHosts[0].alias).toBe('build');
      expect(JSON.parse(readFileSync(join(homeB, '.agent-hub', 'config.json'), 'utf8'))).toMatchObject({ endpoint: base, deviceId: manualId, platform: 'codex' });
      // 平台类型来自环境变量：技能落到 Codex 的目录
      expect(existsSync(join(homeB, '.codex', 'skills', 'hub-index', 'SKILL.md'))).toBe(true);
      expect(existsSync(join(homeB, '.zcode', 'skills'))).toBe(false);

      const again = await late.call('hub_bind', { bind_code: bindCode });
      expect(again.isError).toBe(false);
    } finally {
      await late.close();
    }

    // 命令行：未绑定 → doctor 退出码 1；绑定后 → 0
    const emptyHome = join(workDir, 'home-empty');
    expect((await cli(bundle, emptyHome, 'doctor')).status).toBe(1);
    const doctor = await cli(bundle, homeB, 'doctor');
    expect(doctor.status, doctor.stdout + doctor.stderr).toBe(0);
    expect(doctor.stdout).toContain(`绑定：设备 ${manualId}`);
    expect(doctor.stdout).toContain('结果：正常');
    const set = await cli(bundle, homeB, 'config', 'set', '--interval', '60');
    expect(set.status, set.stdout + set.stderr).toBe(0);
    expect((await cli(bundle, homeB, 'config')).stdout).toContain('同步间隔：60 秒');
    expect((await cli(bundle, homeB, 'no-such-command')).status).toBe(2);
  });

  it('定时自动同步：平台改动后不用手动调用就会更新', async () => {
    const installed = JSON.parse(readFileSync(join(homeA, '.agent-hub', device.id, 'identity.json'), 'utf8')) as Record<string, string>;
    const rt = new HubRuntime(
      {
        version: 1,
        endpoint: base,
        deviceId: device.id,
        syncKey: installed.syncKey!,
        platform: 'zcode',
        intervalSec: 1,
        autoSync: true,
        deviceName: '',
      },
      join(workDir, 'home-timer'),
    );
    try {
      rt.startAutoSync();
      expect(rt.current).toBeNull();
      await vi.waitFor(() => expect(rt.current?.skills[0]?.body).toContain('通知值班同学'), { timeout: 10_000 });

      const updated = await put(`/api/skills/${skill.id}`, {
        name: 'release-checklist',
        description: '发版前的检查清单。需要上线或回滚时使用。',
        body: '# 发版检查\n\n1. 跑一遍回归\n2. 准备好回滚脚本\n3. 通知值班同学\n4. 更新变更记录\n',
      });
      expect(updated.status).toBe(200);
      await vi.waitFor(() => expect(rt.current?.skills[0]?.body).toContain('更新变更记录'), { timeout: 10_000 });
    } finally {
      rt.stopAutoSync();
    }
  });

  it('取消单个目标授权后，即使插件未刷新列表也必须拒绝新连接', async () => {
    const settings = { intervalSec: 300, autoSync: true };
    const url = '/api/devices/' + device.id;
    expect((await put(url, { ...settings, sshHostIds: [], dbConnectionIds: [] })).status).toBe(200);
    expect((await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' })).isError).toBe(true);
    expect((await proc.call('db_query', { connection: 'orders', sql: 'SELECT 1' })).isError).toBe(true);
    expect((await put(url, { ...settings, sshHostIds: null, dbConnectionIds: null })).status).toBe(200);
    expect((await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' })).isError).toBe(false);
  });

  it('凭证在平台上被重置后，旧凭证同步失败并给出明确的处理办法', async () => {
    const rotated = await post(`/api/devices/${device.id}/rotate`);
    expect(rotated.status).toBe(200);
    const blocked = await proc.call('ssh_exec', { host: 'build', command: 'echo hub-ok' });
    expect(blocked.isError).toBe(true);
    expect(existsSync(join(homeA, '.agent-hub', device.id, 'bundle.sealed'))).toBe(false);
    expect((await proc.call('db_query', { connection: 'orders', sql: 'SELECT 1' })).isError).toBe(true);
    const failed = await proc.call('hub_sync');
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('重新导出插件');
    const status = await proc.call('hub_status');
    expect(status.json.lastError).toContain('重置这台设备的凭证');
    // 自动同步也停了，不会拿着失效的凭证一直重试
    expect(existsSync(join(workDir, 'data', 'plugins', 'zcode', device.id, 'agent-hub', 'hub.config.json'))).toBe(false);
  });
});
