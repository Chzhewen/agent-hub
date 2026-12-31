/**
 * 插件暴露给 agent 的 MCP 工具。
 * 工具只返回文本；出错时用 isError 加上能直接照做的说明。
 * 标准输出只能有 MCP 协议消息，诊断信息一律走标准错误。
 */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  CORE_VERSION,
  QueryRejectedError,
  SERVER_ENTRY,
  SshHostKeyRejected,
  connectSsh,
  inspectSql,
  openSession,
  skillDirName,
  sshExec,
  sshTransfer,
  type QueryResult,
} from '@hub/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { PLATFORMS, SYNC_MIN_INTERVAL_SEC, type Platform, type SyncBundle } from '@hub/shared';
import { z } from 'zod';
import { pluginRoot, type SyncSettings } from './config.ts';
import { describeError } from './format.ts';
import { connectionNames, dbTargetOf, findConnection, findHost, hostNames, queryOptionsOf, sshTargetOf } from './lookup.ts';
import { appendAudit, type HubRuntime } from './runtime.ts';

export interface ToolContext {
  /** 取当前运行时；未绑定时抛出的异常信息会原样返回给模型。 */
  runtime(): Promise<HubRuntime>;
  /** 用绑定码绑定平台，成功后返回新的运行时；platform 为空时按环境变量识别。 */
  bind(bindCode: string, platform: Platform | null): Promise<HubRuntime>;
}

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
type SshClient = Awaited<ReturnType<typeof connectSsh>>;
type HostEntry = NonNullable<ReturnType<typeof findHost>>;
type ConnectionEntry = NonNullable<ReturnType<typeof findConnection>>;
type Shape = z.ZodRawShape;
type ArgsOf<S extends Shape> = { [K in keyof S]: z.output<S[K]> };

/** 查询结果进模型上下文前的字节上限：够看清数据，又不至于撑爆一次对话。 */
const TOOL_MAX_BYTES = 48_000;
const LIST_LIMIT = 300;

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
const json = (value: unknown): ToolResult => ok(JSON.stringify(value, null, 1));
const compact = (value: unknown): ToolResult => ok(JSON.stringify(value));

/** 已绑定了才执行工具逻辑；未绑定时把原因返回给模型。 */
function withRuntime<A extends object>(ctx: ToolContext, fn: (rt: HubRuntime, args: A) => Promise<ToolResult>): (args: A) => Promise<ToolResult> {
  return async (args) => {
    let rt: HubRuntime;
    try {
      rt = await ctx.runtime();
    } catch (err) {
      return fail(describeError(err));
    }
    try {
      return await fn(rt, args);
    } catch (err) {
      return fail(describeError(err));
    }
  };
}

/** 注册一个工具：入参用 zod 原始 shape 声明，回调里拿到的就是推断后的类型。 */
function tool<S extends Shape>(
  server: McpServer,
  ctx: ToolContext,
  name: string,
  meta: { title: string; description: string; annotations?: ToolAnnotations },
  schema: S,
  fn: (rt: HubRuntime, args: ArgsOf<S>) => Promise<ToolResult>,
): void {
  // 入参按 schema 由 SDK 校验；这里把回调的入参放宽成 unknown，因为 SDK 对泛型 shape 的回调类型是延迟求值的，TS 对不上号
  server.registerTool(name, { ...meta, inputSchema: z.object(schema) }, withRuntime<ArgsOf<S>>(ctx, fn) as (args: unknown) => Promise<ToolResult>);
}

/** 取当前的能力数据；本机还没有缓存时先同步一次，再告诉模型结果。 */
async function loadBundle(rt: HubRuntime): Promise<SyncBundle | string> {
  // 刚启动时首次同步可能还在落盘技能，等它结束再读
  await rt.whenSettled();
  if (rt.current) return rt.current;
  const outcome = await rt.syncNow('首次');
  if (rt.current) return rt.current;
  return `本机还没有能力数据：${outcome.status === 'error' ? outcome.message : '同步没有完成'}。可以稍后重试 hub_sync。`;
}

function suggestions(names: string[], kind: string): string {
  return names.length ? `可用的${kind}：${names.slice(0, 40).join('、')}${names.length > 40 ? ' 等' : ''}` : `平台上还没有${kind}。`;
}

function hostList(data: SyncBundle) {
  return data.sshHosts.map((h) => ({
    alias: h.alias,
    host: h.host,
    port: h.port,
    user: h.user,
    env: h.env || undefined,
    tags: h.tags ?? [],
    description: h.description || undefined,
  }));
}

function connList(data: SyncBundle) {
  return data.dbConnections.map((c) => ({
    name: c.name,
    engine: c.engine,
    database: c.database,
    mode: c.readOnly === false ? '可写' : '只读',
    tables: data.schemas[c.id]?.tables.length ?? 0,
    notes: c.notes || undefined,
  }));
}

/** 查询结果按列名转成对象；同名列加序号，无名列补一个，保证每列的值都还在。 */
function rowsAsObjects(result: QueryResult): Array<Record<string, unknown>> {
  const names: string[] = [];
  const seen = new Map<string, number>();
  result.columns.forEach((column, index) => {
    const base = column || `col_${index + 1}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    names.push(count === 1 ? base : `${base}_${count}`);
  });
  return result.rows.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])));
}

export function registerHubTools(server: McpServer, ctx: ToolContext): void {
  // ---------- hub_* ----------

  tool(
    server,
    ctx,
    'hub_list',
    {
      title: '列出全部能力',
      description: '列出用户在平台上维护的全部能力：SSH 主机、数据库连接、技能与知识。可按关键词过滤。开始涉及服务器或数据库的任务前先调用它。',
      annotations: { readOnlyHint: true },
    },
    { query: z.string().optional().describe('关键词，匹配别名、名称、说明') },
    async (rt, args) => {
      const data = await loadBundle(rt);
      if (typeof data === 'string') return fail(data);
      const q = (args.query ?? '').trim().toLowerCase();
      const match = (...fields: Array<string | undefined>) => !q || fields.some((f) => (f ?? '').toLowerCase().includes(q));
      return json({
        version: data.v,
        syncedAt: new Date(data.serverTime).toISOString(),
        sshHosts: hostList(data).filter((h) => match(h.alias, h.host, h.description, ...(h.tags ?? []))),
        dbConnections: connList(data).filter((c) => match(c.name, c.database, c.notes)),
        skills: data.skills.filter((s) => s.enabled && match(s.name, s.description)).map((s) => ({ id: s.id, name: s.name, description: s.description, dir: skillDirName('skill', s.name) })),
        knowledge: data.knowledge.filter((k) => k.enabled && match(k.name, k.description)).map((k) => ({ id: k.id, name: k.name, description: k.description, format: k.format, dir: skillDirName('knowledge', k.name) })),
      });
    },
  );

  tool(
    server,
    ctx,
    'hub_get',
    {
      title: '取一条能力的完整内容',
      description: '取一条能力的完整内容：技能返回 SKILL.md 正文，知识返回资料原文，主机和连接返回使用说明。技能名、知识名、主机别名、连接名和 id 都可以。',
      annotations: { readOnlyHint: true },
    },
    { id: z.string().describe('技能名、知识名、主机别名、连接名或能力 id') },
    async (rt, args) => {
      const data = await loadBundle(rt);
      if (typeof data === 'string') return fail(data);
      const id = args.id.trim();
      const skill = data.skills.find((s) => s.id === id || s.name === id);
      if (skill) {
        // 带附属文件（脚本、参考资料）的技能：文件已经随技能落盘，告诉 agent 在哪，正文里的相对路径以那里为基准
        const filesDir = join(rt.skillsDir, skillDirName('skill', skill.name));
        return json({
          type: 'skill',
          name: skill.name,
          description: skill.description,
          body: skill.body,
          ...(skill.files.length > 0 ? { files: skill.files.map((file) => file.path), filesDir } : {}),
        });
      }
      const knowledge = data.knowledge.find((k) => k.id === id || k.name === id);
      if (knowledge) return json({ type: 'knowledge', name: knowledge.name, description: knowledge.description, format: knowledge.format, content: knowledge.content });
      const host = findHost(data, id);
      if (host) {
        return json({
          type: 'sshHost',
          alias: host.alias,
          host: host.host,
          port: host.port,
          user: host.user,
          env: host.env,
          tags: host.tags,
          description: host.description,
          usage: '用 ssh_exec 在这台主机上执行命令；用 ssh_transfer 传输文件。',
        });
      }
      const conn = findConnection(data, id);
      if (conn) {
        return json({
          type: 'dbConnection',
          name: conn.name,
          engine: conn.engine,
          database: conn.database,
          mode: conn.readOnly === false ? '可写' : '只读',
          notes: conn.notes,
          tables: data.schemas[conn.id]?.tables.length ?? 0,
          usage: '先用 db_schema 查看表结构和业务说明，再用 db_query 查询。',
        });
      }
      return fail(`没有 id 为 ${id} 的能力。先调用 hub_list 查看有哪些。`);
    },
  );

  tool(
    server,
    ctx,
    'hub_search',
    {
      title: '搜索能力内容',
      description: '在技能正文、知识内容和各能力的名称与说明里做关键词搜索，返回命中的片段。',
      annotations: { readOnlyHint: true },
    },
    { query: z.string().min(1).describe('关键词') },
    async (rt, args) => {
      const data = await loadBundle(rt);
      if (typeof data === 'string') return fail(data);
      const q = args.query.trim().toLowerCase();
      const hits: Array<{ id: string; type: string; name: string; where: string; snippet?: string }> = [];
      const scan = (type: string, id: string, name: string, description: string, body: string) => {
        if (name.toLowerCase().includes(q) || description.toLowerCase().includes(q)) hits.push({ id, type, name, where: '名称或说明' });
        const index = body.toLowerCase().indexOf(q);
        if (index >= 0) hits.push({ id, type, name, where: '正文', snippet: body.slice(Math.max(0, index - 60), index + q.length + 80).replace(/\s+/g, ' ') });
      };
      for (const s of data.skills) scan('skill', s.id, s.name, s.description, s.body);
      for (const k of data.knowledge) scan('knowledge', k.id, k.name, k.description, k.content);
      for (const h of data.sshHosts) scan('sshHost', h.id, h.alias, h.description ?? '', [h.host, h.user, ...(h.tags ?? [])].join(' '));
      for (const c of data.dbConnections) scan('dbConnection', c.id, c.name, c.notes ?? '', [c.database, c.engine].join(' '));
      if (hits.length === 0) return fail(`没有找到包含"${args.query}"的能力。`);
      return json({ query: args.query, total: hits.length, hits: hits.slice(0, 50) });
    },
  );

  tool(
    server,
    ctx,
    'hub_sync',
    {
      title: '立即同步',
      description: '立刻从平台拉取最新能力数据。做重要操作前、或怀疑数据过期时调用。',
      // 只是拉取并覆盖本机缓存，不破坏任何东西；平台按这些标注决定要不要弹确认，要如实写
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    {},
    async (rt) => {
      const outcome = await rt.syncNow('手动');
      if (outcome.status === 'error') return fail(outcome.message);
      const counts = outcome.counts;
      const summary = counts ? ` 主机 ${counts.sshHosts}、连接 ${counts.dbConnections}、技能 ${counts.skills}、知识 ${counts.knowledge}。` : '';
      return ok(outcome.message + summary);
    },
  );

  server.registerTool(
    'hub_status',
    {
      title: '同步状态',
      description: '查看插件的绑定信息、同步状态、数据版本和最近一次错误。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      let rt: HubRuntime;
      try {
        rt = await ctx.runtime();
      } catch (err) {
        return fail(`${describeError(err)}\n处理：在平台的「导出与设备」里复制绑定码，然后调用 hub_bind。`);
      }
      // 刚启动时首次同步可能还没完成：等它结束；本机没有缓存就主动同步一次
      await rt.whenSettled();
      if (!rt.current) await rt.syncNow('状态查询');
      const s = rt.snapshot;
      return json({
        endpoint: rt.config.endpoint,
        deviceId: rt.config.deviceId,
        platform: rt.config.platform,
        autoSync: rt.config.autoSync,
        intervalSec: rt.config.intervalSec,
        version: s.lastVersion,
        lastSyncAt: s.lastSyncAt ? new Date(s.lastSyncAt).toISOString() : null,
        lastAttemptAt: s.lastAttemptAt ? new Date(s.lastAttemptAt).toISOString() : null,
        lastError: s.lastError,
        counts: rt.current
          ? { sshHosts: rt.current.sshHosts.length, dbConnections: rt.current.dbConnections.length, skills: rt.current.skills.length, knowledge: rt.current.knowledge.length }
          : null,
        skillsDir: rt.skillsDir,
        materializedVersion: s.materializedVersion,
        pluginVersion: CORE_VERSION,
      });
    },
  );

  server.registerTool(
    'hub_bind',
    {
      title: '绑定平台',
      description: '插件还没有绑定平台时，用平台「导出与设备」页面给出的绑定码完成绑定并同步。已经绑定过的话直接返回当前状态。',
      inputSchema: {
        bind_code: z.string().min(10).describe('平台上复制的绑定码'),
        platform: z.enum(PLATFORMS).optional().describe('插件运行在哪个平台上，决定技能落到哪个目录；不填按当前环境自动识别'),
      },
      // 重新绑定会替换这台设备的身份和本机缓存
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async (args) => {
      let rt: HubRuntime;
      try {
        rt = await ctx.runtime();
      } catch {
        try {
          rt = await ctx.bind(args.bind_code, args.platform ?? null);
        } catch (err) {
          return fail(`绑定失败：${describeError(err)}`);
        }
      }
      const outcome = await rt.syncNow('绑定后');
      return outcome.status === 'error' ? fail(`已绑定，但同步失败：${outcome.message}`) : ok(`绑定成功。${outcome.message}`);
    },
  );

  tool(
    server,
    ctx,
    'hub_config',
    {
      title: '查看或修改同步设置',
      description: '查看这台设备的同步设置；也可以修改自动同步开关和同步间隔（秒，最小 30，默认 300）。修改后立即生效并保存。',
      // 会写本机的设置文件，不能标成只读；改的只是同步设置，不涉及外部系统
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      interval_sec: z.number().int().min(SYNC_MIN_INTERVAL_SEC).max(86_400).optional().describe('自动同步间隔（秒）'),
      auto_sync: z.boolean().optional().describe('是否开启自动同步'),
    },
    async (rt, args) => {
      let settings: SyncSettings = { autoSync: rt.config.autoSync, intervalSec: rt.config.intervalSec };
      if (args.interval_sec !== undefined || args.auto_sync !== undefined) {
        try {
          settings = await rt.configure({ intervalSec: args.interval_sec, autoSync: args.auto_sync });
        } catch (err) {
          return fail(`设置没有保存成功：${describeError(err)}`);
        }
      }
      return json({ ...settings, savedTo: rt.settingsPath });
    },
  );

  // ---------- ssh_* ----------

  tool(
    server,
    ctx,
    'ssh_hosts',
    {
      title: 'SSH 主机列表',
      description: '列出可以操作的 SSH 主机（别名、地址、用户、说明）。对话里用别名指定主机。',
      annotations: { readOnlyHint: true },
    },
    { query: z.string().optional().describe('按别名或说明过滤') },
    async (rt, args) => {
      const data = await loadBundle(rt);
      if (typeof data === 'string') return fail(data);
      const q = (args.query ?? '').trim().toLowerCase();
      const hosts = hostList(data).filter((h) => !q || h.alias.toLowerCase().includes(q) || (h.description ?? '').toLowerCase().includes(q));
      return json({ count: hosts.length, hosts });
    },
  );

  const resolveHost = async (rt: HubRuntime, query: string): Promise<{ host: HostEntry } | ToolResult> => {
    const data = await loadBundle(rt);
    if (typeof data === 'string') return fail(data);
    const host = findHost(data, query);
    if (!host) return fail(`没有名为"${query}"的主机。${suggestions(hostNames(data), '主机别名')}`);
    const target = await rt.target('ssh', host.id);
    if (!target.password && !target.privateKey) return fail(`主机 ${host.alias} 在平台上没有保存凭证，请先在平台上补填。`);
    return { host: target };
  };

  /** 建连并记录首次看到的指纹；失败时返回给模型的说明。 */
  const connect = async (rt: HubRuntime, host: HostEntry): Promise<{ client: SshClient } | ToolResult> => {
    try {
      const client = await connectSsh(sshTargetOf(host), rt.hostKeys);
      await rt.hostKeys.save();
      return { client };
    } catch (err) {
      await rt.hostKeys.save().catch(() => undefined);
      if (err instanceof SshHostKeyRejected) {
        const forget = `node "${join(pluginRoot(), SERVER_ENTRY)}" hostkeys forget ${host.host} ${host.port}`;
        return fail(`${err.message}\n处理：请用户确认这台主机确实重装或更换过密钥后，在本机运行下面的命令清除旧指纹，再重试：\n${forget}`);
      }
      return fail(`无法连接 ${host.alias}（${host.host}:${host.port}）：${describeError(err)}`);
    }
  };

  tool(
    server,
    ctx,
    'ssh_exec',
    {
      title: '在主机上执行命令',
      description: '在指定主机上执行一条非交互命令，返回退出码、stdout 和 stderr。输出过长时保留首尾。凭证由工具内部使用。',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    {
      host: z.string().min(1).describe('主机别名（见 ssh_hosts）'),
      command: z.string().min(1).describe('要执行的命令，非交互'),
      timeout_sec: z.number().int().min(1).max(900).optional().describe('超时秒数，默认 60'),
    },
    async (rt, args) => {
      const found = await resolveHost(rt, args.host);
      if (!('host' in found)) return found;
      const { host } = found;
      const started = Date.now();
      const connected = await connect(rt, host);
      if (!('client' in connected)) return connected;
      try {
        const result = await sshExec(connected.client, args.command, { timeoutMs: (args.timeout_sec ?? 60) * 1000 });
        appendAudit(rt.dir, {
          at: started,
          tool: 'ssh_exec',
          args: { host: host.alias },
          ok: result.code === 0 && !result.timedOut,
          durationMs: result.durationMs,
          detail: `exit ${result.code ?? 'n/a'}`,
        });
        const lines = [
          `主机：${host.alias}（${host.host}:${host.port}）`,
          `退出码：${result.code ?? '未返回'}${result.signal ? `，信号：${result.signal}` : ''}${result.timedOut ? '，已超时中断' : ''}，耗时 ${result.durationMs}ms`,
          'stdout:',
          result.stdout || '(空)',
        ];
        if (result.stdoutTruncated) lines.push('（stdout 过长，中间部分已省略）');
        lines.push('stderr:', result.stderr || '(空)');
        if (result.stderrTruncated) lines.push('（stderr 过长，中间部分已省略）');
        return ok(lines.join('\n'));
      } catch (err) {
        return fail(`在 ${host.alias} 上执行命令失败：${describeError(err)}`);
      } finally {
        connected.client.end();
      }
    },
  );

  tool(
    server,
    ctx,
    'ssh_transfer',
    {
      title: '上传或下载文件',
      description: '通过 SFTP 在本机和主机之间传输单个文件。上传要求本机文件已存在。',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    {
      host: z.string().min(1).describe('主机别名'),
      direction: z.enum(['upload', 'download']).describe('upload：本机 → 主机；download：主机 → 本机'),
      local_path: z.string().min(1).describe('本机路径'),
      remote_path: z.string().min(1).describe('主机上的路径'),
    },
    async (rt, args) => {
      const found = await resolveHost(rt, args.host);
      if (!('host' in found)) return found;
      const { host } = found;
      if (args.direction === 'upload' && !existsSync(args.local_path)) return fail(`本机文件不存在：${args.local_path}`);
      const started = Date.now();
      const connected = await connect(rt, host);
      if (!('client' in connected)) return connected;
      try {
        await sshTransfer(connected.client, args.direction, args.local_path, args.remote_path);
      } catch (err) {
        return fail(`传输失败：${describeError(err)}`);
      } finally {
        connected.client.end();
      }
      const size = existsSync(args.local_path) ? statSync(args.local_path).size : null;
      appendAudit(rt.dir, {
        at: started,
        tool: 'ssh_transfer',
        args: { host: host.alias, direction: args.direction },
        ok: true,
        durationMs: Date.now() - started,
        detail: size === null ? undefined : `${size} bytes`,
      });
      const route = args.direction === 'upload' ? `${args.local_path} → ${host.alias}:${args.remote_path}` : `${host.alias}:${args.remote_path} → ${args.local_path}`;
      return ok(`${args.direction === 'upload' ? '上传' : '下载'}完成：${route}${size !== null ? `（${size} 字节）` : ''}`);
    },
  );

  // ---------- db_* ----------

  tool(server, ctx, 'db_list', { title: '数据库连接列表', description: '列出可以查询的数据库连接（名称、引擎、库名、只读或可写、说明）。', annotations: { readOnlyHint: true } }, {}, async (rt) => {
    const data = await loadBundle(rt);
    if (typeof data === 'string') return fail(data);
    const connections = connList(data);
    return json({ count: connections.length, connections });
  });

  const resolveConnection = async (rt: HubRuntime, query: string): Promise<{ conn: ConnectionEntry; data: SyncBundle } | ToolResult> => {
    const data = await loadBundle(rt);
    if (typeof data === 'string') return fail(data);
    const conn = findConnection(data, query);
    if (!conn) return fail(`没有名为"${query}"的连接。${suggestions(connectionNames(data), '连接名')}`);
    return { conn, data };
  };

  tool(
    server,
    ctx,
    'db_schema',
    {
      title: '查看表结构',
      description: '查看某个连接的表清单，或某张表的字段、类型、外键，以及用户在平台上写的业务说明。写 SQL 之前先调用它。',
      annotations: { readOnlyHint: true },
    },
    {
      connection: z.string().min(1).describe('连接名（见 db_list）'),
      schema: z.string().optional().describe('只看某个 schema（PostgreSQL 有多个 schema 时用）'),
      table: z.string().optional().describe('表名；不给就列出全部表'),
    },
    async (rt, args) => {
      const found = await resolveConnection(rt, args.connection);
      if (!('conn' in found)) return found;
      const { conn, data } = found;
      const schema = data.schemas[conn.id];
      // 提示里给出这个引擎能直接执行的列表语句：PostgreSQL 不支持 SHOW TABLES
      const listSql = conn.engine === 'postgres' ? "select tablename from pg_tables where schemaname = 'public'" : 'SHOW TABLES';
      if (!schema) return fail(`连接 ${conn.name} 还没有采集表结构。请到平台上点「采集表结构」后调用 hub_sync；也可以先用 db_query 执行 ${listSql} 自己看表。`);
      let tables = schema.tables;
      if (args.schema) tables = tables.filter((t) => t.schema === args.schema);

      if (!args.table) {
        if (tables.length === 0) return fail(`连接 ${conn.name} 下没有匹配的表。`);
        return json({
          connection: conn.name,
          collectedAt: new Date(schema.collectedAt).toISOString(),
          schemas: [...new Set(tables.map((t) => t.schema))],
          tableCount: tables.length,
          tables: tables.slice(0, LIST_LIMIT).map((t) => ({ schema: t.schema, name: t.name, type: t.type, estimatedRows: t.rows, comment: t.comment || undefined, note: t.note || undefined })),
          truncated: tables.length > LIST_LIMIT,
          warnings: schema.warnings.length ? schema.warnings : undefined,
        });
      }

      const wanted = args.table.toLowerCase();
      const matches = tables.filter((t) => t.name.toLowerCase() === wanted);
      if (matches.length === 0) {
        const near = tables.filter((t) => t.name.toLowerCase().includes(wanted)).map((t) => `${t.schema}.${t.name}`);
        return fail(`连接 ${conn.name} 里没有表"${args.table}"。${near.length ? `相近的表：${near.slice(0, 20).join('、')}` : ''}`);
      }
      if (matches.length > 1) return fail(`多个 schema 里都有表 ${args.table}：${matches.map((t) => t.schema).join('、')}。请用 schema 参数指定。`);
      const table = matches[0]!;
      return json({
        connection: conn.name,
        table: `${table.schema}.${table.name}`,
        type: table.type,
        comment: table.comment || undefined,
        note: table.note || undefined,
        estimatedRows: table.rows,
        columns: table.columns.map((c) => ({
          name: c.name,
          type: c.type,
          nullable: c.nullable,
          key: c.key || undefined,
          default: c.default ?? undefined,
          comment: c.comment || undefined,
          note: c.note || undefined,
        })),
        foreignKeys: table.foreignKeys,
      });
    },
  );

  /**
   * 执行一条语句。
   * db_query 永远按只读规则校验语句：哪怕连接本身可写，写入也只能走 db_exec，这样平台的权限提示和工具标注是一致的。
   */
  const runSql = async (rt: HubRuntime, connection: string, sql: string, write: boolean): Promise<ToolResult> => {
    const found = await resolveConnection(rt, connection);
    if (!('conn' in found)) return found;
    const conn = await rt.target('db', found.conn.id);
    // 不在这里检查有没有密码：没保存密码就按空密码连接，登录失败时把数据库的原因原样告诉 agent
    if (write && conn.readOnly !== false) return fail(`连接 ${conn.name} 是只读的，只能用 db_query。需要写入时请用户在平台上把这个连接改成可写。`);

    const options = queryOptionsOf(conn);
    const tool = write ? 'db_exec' : 'db_query';
    const started = Date.now();
    // 先过防护规则再建连：不合规的语句不用等数据库
    const verdict = inspectSql(conn.engine, sql, !write);
    if (!verdict.ok) {
      appendAudit(rt.dir, { at: started, tool, args: { connection: conn.name }, ok: false, durationMs: 0, detail: 'rejected by guard' });
      return fail(`语句被防护规则拒绝：${verdict.reason}`);
    }
    let result: QueryResult;
    try {
      const session = await openSession(dbTargetOf(conn), { readOnly: conn.readOnly !== false, queryTimeoutSec: options.queryTimeoutSec });
      try {
        result = await session.query(sql, { ...options, readOnly: !write, maxBytes: TOOL_MAX_BYTES });
      } finally {
        await session.close().catch(() => undefined);
      }
    } catch (err) {
      const rejected = err instanceof QueryRejectedError;
      appendAudit(rt.dir, {
        at: started,
        tool,
        args: { connection: conn.name },
        ok: false,
        durationMs: Date.now() - started,
        detail: rejected ? 'rejected by guard' : describeError(err).slice(0, 200),
      });
      if (rejected) return fail(`语句被防护规则拒绝：${describeError(err)}`);
      // 没保存密码的连接是按空密码连的：登录被拒时提醒 agent，这个库可能其实需要密码
      const noPassword = conn.password ? '' : '（这个连接在平台上没有保存密码，是按空密码连接的；如果这个库需要密码，请用户在平台上补填）';
      return fail(`执行失败：${describeError(err)}${noPassword}`);
    }
    appendAudit(rt.dir, { at: started, tool, args: { connection: conn.name }, ok: true, durationMs: result.durationMs, detail: `${result.rowCount} rows` });
    const payload: Record<string, unknown> = {
      connection: conn.name,
      rowCount: result.rowCount,
      truncated: result.truncated,
      redacted: result.redacted,
      sql: result.sql,
      rows: rowsAsObjects(result),
    };
    if (result.truncated) payload.note = `结果没有全部返回（行数上限 ${options.rowLimit} 或字节上限）。请加 WHERE 条件、只取需要的列，或用 LIMIT 分批查。`;
    return compact(payload);
  };

  tool(
    server,
    ctx,
    'db_query',
    {
      title: '执行查询',
      description: '在一个数据库连接上执行一条查询语句（SELECT / SHOW / DESC / EXPLAIN / WITH）。只读连接只能用这个工具。没有 LIMIT 的查询会自动补上行数上限。',
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    {
      connection: z.string().min(1).describe('连接名（见 db_list）'),
      sql: z.string().min(1).describe('单条查询语句'),
    },
    async (rt, args) => runSql(rt, args.connection, args.sql, false),
  );

  tool(
    server,
    ctx,
    'db_exec',
    {
      title: '执行写入语句',
      description: '在允许写入的连接上执行一条写入语句（INSERT / UPDATE / DELETE / DDL）。只读连接不能使用。执行前先用 db_query 确认影响范围。',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    {
      connection: z.string().min(1).describe('连接名，必须是可写连接'),
      sql: z.string().min(1).describe('单条写入语句'),
    },
    async (rt, args) => runSql(rt, args.connection, args.sql, true),
  );
}
