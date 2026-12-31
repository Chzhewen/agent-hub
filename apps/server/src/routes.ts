/**
 * 平台的 HTTP 接口，全部在 /api 下。
 * 登录靠会话 cookie；/api/sync/* 用设备凭证（Bearer），不走 cookie。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  HostKeyStore,
  QueryRejectedError,
  SyncAuthError,
  dbIntrospect,
  dbQuery,
  dbTest,
  hashPassword,
  inspectSql,
  parseDshDatasourceFile,
  parseDshSshFile,
  readSkillFiles,
  scanSkillRoots,
  sealPayload,
  sshTest,
  syncKeyToBytes,
  verifyPassword,
  zipInstallSkill,
  type DbTarget,
  type HostKeyPolicy,
} from '@hub/core';
import {
  dbConnectionInputSchema,
  deviceInputSchema,
  deviceScopeSchema,
  knowledgeInputSchema,
  passwordChangeSchema,
  passwordResetSchema,
  skillInputSchema,
  sshHostInputSchema,
  userCreateSchema,
  type Annotation,
  type DbSchema,
  type Overview,
  type SshHostInput,
  type SyncAck,
  type SyncManifest,
  type TestResult,
  type UserInfo,
} from '@hub/shared';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import type { Config } from './config.ts';
import { bindCodeFor, exportDirs, exportPlugin, readExportedSyncKey } from './exporter.ts';
import { HttpError, messageOf, parseJson, pathId, toArrayBuffer } from './http.ts';
import type { AccountRow, Store } from './store.ts';

const SESSION_COOKIE = 'hub_session';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_ADMIN_PASSWORD = 'admin123';

function isLoopbackUrl(value: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname);
  } catch {
    return false;
  }
}

export interface Deps {
  config: Config;
  store: Store;
  hostKeys: HostKeyStore;
}

type AppEnv = { Variables: { accountId: string } };

export function createApp(deps: Deps): Hono<AppEnv> {
  const { store, config, hostKeys } = deps;
  const app = new Hono<AppEnv>();
  store.migrateHostKeys(() => existsSync(hostKeys.path) ? JSON.parse(readFileSync(hostKeys.path, 'utf8')) : {});
  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (!c.req.path.startsWith('/api/sync/') && c.req.header('Sec-Fetch-Site') === 'cross-site') {
      throw new HttpError(403, '请在平台页面操作');
    }
    await next();
  });

  /** 内置管理员就是 HUB_ADMIN_USER 指定的那个账号：只有它能管理用户、从本机导入。 */
  const isAdmin = (accountId: string): boolean => store.usernameOf(accountId) === config.adminUser;
  function requireAdmin(c: Context<AppEnv>, message = '只有管理员可以执行这个操作'): string {
    const accountId = c.get('accountId');
    if (!isAdmin(accountId)) throw new HttpError(403, message);
    return accountId;
  }

  // 服务端按账号限制密码及动态码尝试。失败窗口有界，不依赖来访者提供的请求头。
  const failures = new Map<string, { count: number; until: number }>();
  function checkLimit(key: string) {
    const entry = failures.get(key);
    if (entry && entry.until <= Date.now()) failures.delete(key);
    else if (entry && entry.count >= 5) throw new HttpError(429, '尝试次数过多，请 30 秒后再试');
  }
  function failed(key: string) {
    const count = (failures.get(key)?.count ?? 0) + 1;
    if (failures.size >= 5000) failures.delete(failures.keys().next().value!);
    failures.set(key, { count, until: Date.now() + 30_000 });
  }
  const credentials = z.object({ password: z.string().min(1).max(1024), otp: z.string().trim().max(64).default('') });
  function recheck(id: string, body: z.infer<typeof credentials>, operation: 'verify' | 'setup' | 'enable' | 'disable', token: string) {
    const key = 'verify:' + id;
    checkLimit(key);
    const account = store.accountById(id);
    const passwordOk = account && verifyPassword(body.password, account.password_hash);
    const needOtp = store.hasTotp(id);
    let valid = !!passwordOk;
    if (passwordOk) {
      if (operation === 'enable') valid = store.verifyTotp(id, body.otp, token);
      else if (operation === 'setup') valid = !needOtp;
      else if (needOtp || operation === 'disable') valid = /^\d{6}$/.test(body.otp) && store.verifyTotp(id, body.otp);
    }
    if (!valid) {
      failed(key);
      store.audit(id, '二次验证失败');
      throw new HttpError(403, '密码或动态码不正确，已用过的动态码不能重复使用');
    }
    failures.delete(key);
    store.verifySession(token);
    store.audit(id, '二次验证通过');
  }

  // ---------- 登录 ----------

  /** 登录页的提示：还在用初始密码时提醒一下。每次请求现算，管理员改完密码后提示马上消失。 */
  app.get('/api/auth/login-hint', (c) => {
    const admin = store.accountByUsername(config.adminUser);
    const defaultPasswordInUse = !!admin && isLoopbackUrl(config.publicEndpoint) && verifyPassword(DEFAULT_ADMIN_PASSWORD, admin.password_hash);
    return c.json({ defaultPasswordInUse, adminUser: defaultPasswordInUse ? config.adminUser : 'admin' });
  });

  app.post('/api/auth/login', async (c) => {
    const body = await parseJson(c, credentials.extend({ username: z.string().min(1).max(128) }));
    const account = store.accountByUsername(body.username);
    const key = 'login:' + (account?.id ?? 'unknown');
    checkLimit(key);
    if (!account || !verifyPassword(body.password, account.password_hash) || (store.hasTotp(account.id) ? !store.verifyTotp(account.id, body.otp) : !!body.otp)) {
      failed(key);
      if (account) store.audit(account.id, '登录验证失败');
      return c.json({ error: '用户名、密码或动态码不正确' }, 401);
    }
    failures.delete(key);
    const token = randomBytes(32).toString('base64url');
    store.createSession(account.id, token, SESSION_TTL_MS);
    store.audit(account.id, '登录成功');
    setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: config.publicEndpoint.startsWith('https://'), sameSite: 'Lax', path: '/', maxAge: SESSION_TTL_MS / 1000 });
    return c.json({ username: account.username, isAdmin: account.username === config.adminUser });
  });

  // ---------- 登录检查（登录和同步接口除外） ----------

  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/sync/')) return next();
    const token = getCookie(c, SESSION_COOKIE);
    const accountId = token ? store.accountForSession(token) : undefined;
    if (!accountId) return c.json({ error: '未登录' }, 401);
    c.set('accountId', accountId);
    const sensitive = /^\/api\/(devices|users|host-keys|ssh-hosts|db-connections|import)(\/|$)/.test(c.req.path)
      && (c.req.method !== 'GET' || /\/(bind-code|download)$/.test(c.req.path));
    if (sensitive && !store.recentlyVerified(token!)) throw new HttpError(428, '请重新验证登录密码');
    await next();
  });

  app.get('/api/security/events', (c) => c.json(store.securityEvents(c.get('accountId'))));
  app.post('/api/auth/verify', async (c) => {
    const id = c.get('accountId');
    const token = getCookie(c, SESSION_COOKIE)!;
    const body = await parseJson(c, credentials);
    if (!store.accountForSession(token)) throw new HttpError(401, '请重新登录');
    recheck(id, body, 'verify', token);
    return c.json({ ok: true });
  });

  app.get('/api/auth/totp', (c) => c.json({ enabled: store.hasTotp(c.get('accountId')) }));
  app.post('/api/auth/totp/:operation', async (c) => {
    const id = c.get('accountId');
    const op = pathId(c, 'operation');
    if (op !== 'setup' && op !== 'enable' && op !== 'disable') throw new HttpError(404, '操作不存在');
    const token = getCookie(c, SESSION_COOKIE)!;
    const body = await parseJson(c, credentials);
    if (!store.accountForSession(token)) throw new HttpError(401, '请重新登录');
    recheck(id, body, op, token);
    if (op === 'setup') return c.json(store.beginTotp(id, token));
    if (op === 'disable') store.removeTotp(id);
    store.deleteSessionsOf(id, token);
    store.audit(id, op === 'enable' ? '开启两步验证' : '关闭两步验证');
    return c.json({ ok: true });
  });

  app.use('/api/*', async (c, next) => {
    const id = c.get('accountId');
    await next();
    if (id && c.req.method !== 'GET' && !c.req.path.startsWith('/api/devices') && c.res.ok) {
      const [, , category, resource, action] = c.req.path.split('/');
      store.audit(id, [c.req.method, category, action].filter(Boolean).join(' '), resource ?? '');
    }
  });

  app.post('/api/auth/logout', (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (token) store.deleteSession(token);
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.get('/api/auth/me', (c) => {
    const accountId = c.get('accountId');
    return c.json({ username: store.usernameOf(accountId), isAdmin: isAdmin(accountId) });
  });

  /** 修改自己的密码。改完以后正在用的这个会话保留，别的会话全部失效。 */
  app.post('/api/auth/password', async (c) => {
    const accountId = c.get('accountId');
    const body = await parseJson(c, passwordChangeSchema);
    const account = store.accountById(accountId);
    const changeKey = 'change:' + accountId;
    checkLimit(changeKey);
    if (!account || !verifyPassword(body.currentPassword, account.password_hash)) {
      failed(changeKey);
      throw new HttpError(400, '当前密码不正确');
    }
    failures.delete(changeKey);
    store.setPassword(accountId, hashPassword(body.newPassword));
    store.deleteSessionsOf(accountId, getCookie(c, SESSION_COOKIE));
    return c.json({ ok: true });
  });

  // ---------- 概览 ----------

  app.get('/api/overview', (c) => {
    const accountId = c.get('accountId');
    const dshPaths = config.dshPaths;
    // 从本机导入只有管理员能用
    const localImport = config.allowLocalImport && isAdmin(accountId);
    const overview: Overview = {
      ...store.counts(accountId),
      capabilityVersion: store.version(accountId),
      dshImport: {
        available: localImport,
        sshPath: localImport ? dshPaths.ssh : null,
        datasourcePath: localImport ? dshPaths.datasource : null,
        importedAt: store.dshImportedAt(accountId),
      },
    };
    return c.json(overview);
  });

  // ---------- SSH 主机 ----------

  app.get('/api/ssh-hosts', (c) => c.json(store.listSshHosts(c.get('accountId'))));

  app.post('/api/ssh-hosts', async (c) => c.json(store.createSshHost(c.get('accountId'), await parseJson(c, sshHostInputSchema)), 201));

  app.put('/api/ssh-hosts/:id', async (c) =>
    c.json(store.updateSshHost(c.get('accountId'), pathId(c, 'id'), await parseJson(c, sshHostInputSchema))),
  );

  app.delete('/api/ssh-hosts/:id', (c) => c.json({ ok: store.deleteSshHost(c.get('accountId'), pathId(c, 'id')) }));

  /** 测试连接：首次连接会记录主机指纹，之后指纹变了就拒绝。 */
  app.post('/api/ssh-hosts/:id/test', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const host = store.getSshHost(accountId, id);
    if (!host) throw new HttpError(404, '主机不存在');
    const secret = store.sshSecret(accountId, id);
    let hostKey: { known: boolean; changed: boolean; fingerprint: string } | null = null;
    const policy: HostKeyPolicy = {
      verify: async (hostname, port, fingerprint) => {
        const verdict = store.checkHostKey(accountId, hostname, port, fingerprint);
        hostKey = { known: verdict.known, changed: verdict.changed, fingerprint: verdict.fingerprint };
        return verdict.ok;
      },
    };
    let result: TestResult;
    if (host.authKind === 'key' && !secret?.privateKey) {
      result = { ok: false, at: Date.now(), durationMs: 0, message: '这台主机还没有填写私钥' };
    } else if (host.authKind === 'password' && !secret?.password) {
      result = { ok: false, at: Date.now(), durationMs: 0, message: '这台主机还没有填写密码' };
    } else {
      result = await sshTest(
        {
          host: host.host,
          port: host.port,
          user: host.user,
          authKind: host.authKind,
          password: secret?.password,
          privateKey: secret?.privateKey,
          passphrase: secret?.passphrase,
          timeoutMs: host.timeoutMs ?? 15_000,
        },
        policy,
      );
    }
    return c.json({ result, host: store.recordSshTest(accountId, id, result), hostKey });
  });

  app.get('/api/host-keys', async (c) => c.json(store.hostKeys(c.get('accountId'))));

  /** 人工核实过新指纹后，删掉旧记录让下次连接重新记录。 */
  app.delete('/api/host-keys', async (c) => {
    const body = await parseJson(c, z.object({ host: z.string().min(1), port: z.number().int().min(1).max(65535) }));
    store.forgetHostKey(c.get('accountId'), body.host, body.port);
    return c.json({ ok: true });
  });

  // ---------- 数据库连接 ----------

  function dbTargetOf(accountId: string, id: string): DbTarget {
    const conn = store.getDbConnection(accountId, id);
    if (!conn) throw new HttpError(404, '连接不存在');
    // 不填密码是合法的（比如内网不设密码的 Doris）：按空密码去连，能不能登录由数据库说了算
    return { engine: conn.engine, host: conn.host, port: conn.port, database: conn.database, user: conn.user, password: store.dbSecret(accountId, id) ?? '', ssl: conn.ssl };
  }

  app.get('/api/db-connections', (c) => c.json(store.listDbConnections(c.get('accountId'))));

  app.post('/api/db-connections', async (c) =>
    c.json(store.createDbConnection(c.get('accountId'), await parseJson(c, dbConnectionInputSchema)), 201),
  );

  app.put('/api/db-connections/:id', async (c) =>
    c.json(store.updateDbConnection(c.get('accountId'), pathId(c, 'id'), await parseJson(c, dbConnectionInputSchema))),
  );

  app.delete('/api/db-connections/:id', (c) => c.json({ ok: store.deleteDbConnection(c.get('accountId'), pathId(c, 'id')) }));

  app.post('/api/db-connections/:id/test', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const result = await dbTest(dbTargetOf(accountId, id));
    return c.json({ result, connection: store.recordDbTest(accountId, id, result) });
  });

  /** 采集表结构。耗时与表的数量有关。 */
  app.post('/api/db-connections/:id/collect', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    let schema: DbSchema;
    try {
      schema = await dbIntrospect(dbTargetOf(accountId, id));
    } catch (err) {
      throw new HttpError(502, messageOf(err));
    }
    return c.json(store.saveSchema(accountId, id, schema));
  });

  app.get('/api/db-connections/:id/schema', (c) => {
    const schema = store.schema(c.get('accountId'), pathId(c, 'id'));
    return schema ? c.json(schema) : c.json({ error: '还没有采集表结构' }, 404);
  });

  /** 写一条业务说明（表或字段）；说明为空表示删除。 */
  app.put('/api/db-connections/:id/annotations', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const body = await parseJson(
      c,
      z.object({
        schemaName: z.string().min(1).max(255),
        tableName: z.string().min(1).max(255),
        columnName: z.string().min(1).max(255).nullable().optional(),
        note: z.string().max(2000),
      }),
    );
    const annotation: Annotation = { schemaName: body.schemaName, tableName: body.tableName, columnName: body.columnName ?? null, note: body.note };
    const schema = store.setAnnotation(accountId, id, annotation);
    return schema ? c.json(schema) : c.json({ error: '还没有采集表结构' }, 404);
  });

  /** 在平台上预览一张表的数据：只读会话 + 行数上限，表必须出现在已采集的表结构里。 */
  app.post('/api/db-connections/:id/preview', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const body = await parseJson(
      c,
      z.object({ schemaName: z.string().min(1).max(255), tableName: z.string().min(1).max(255), limit: z.number().int().min(1).max(500).default(50) }),
    );
    const schema = store.schema(accountId, id);
    if (!schema) throw new HttpError(409, '请先采集表结构，再预览数据');
    if (!schema.tables.some((t) => t.schema === body.schemaName && t.name === body.tableName)) throw new HttpError(404, '表结构里没有这张表');
    const target = dbTargetOf(accountId, id);
    const quote = target.engine === 'postgres' ? (name: string) => `"${name.replace(/"/g, '""')}"` : (name: string) => `\`${name.replace(/`/g, '``')}\``;
    const sql = `SELECT * FROM ${quote(body.schemaName)}.${quote(body.tableName)} LIMIT ${body.limit}`;
    try {
      const result = await dbQuery(target, sql, { rowLimit: body.limit, readOnly: true, queryTimeoutSec: 30, redactColumns: [], maxBytes: 400_000 });
      return c.json({ columns: result.columns, rows: result.rows, rowCount: result.rowCount, truncated: result.truncated, durationMs: result.durationMs });
    } catch (err) {
      throw new HttpError(502, messageOf(err));
    }
  });

  /** 在平台上执行一条只读查询：语句防护 + 只读会话 + 行数上限。可写连接在平台上也只能查。 */
  app.post('/api/db-connections/:id/query', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const conn = store.getDbConnection(accountId, id);
    if (!conn) throw new HttpError(404, '连接不存在');
    const body = await parseJson(c, z.object({ sql: z.string().min(1).max(20_000), limit: z.number().int().min(1).max(500).default(100) }));
    // 先过防护规则再建连：不合规的语句不用等数据库
    const verdict = inspectSql(conn.engine, body.sql, true);
    if (!verdict.ok) throw new HttpError(400, `语句被防护规则拒绝：${verdict.reason}`);
    try {
      const result = await dbQuery(dbTargetOf(accountId, id), body.sql, {
        rowLimit: body.limit,
        readOnly: true,
        queryTimeoutSec: conn.queryTimeoutSec ?? 30,
        redactColumns: conn.redactColumns ?? [],
        maxBytes: 400_000,
      });
      return c.json({ columns: result.columns, rows: result.rows, rowCount: result.rowCount, truncated: result.truncated, redacted: result.redacted, durationMs: result.durationMs });
    } catch (err) {
      if (err instanceof QueryRejectedError) throw new HttpError(400, `语句被防护规则拒绝：${err.message}`);
      throw new HttpError(502, messageOf(err));
    }
  });

  // ---------- 技能与知识 ----------

  app.get('/api/skills', (c) => c.json(store.listSkills(c.get('accountId'))));
  app.get('/api/skills/:id', (c) => c.json(store.getSkill(c.get('accountId'), pathId(c, 'id'))));
  app.post('/api/skills', async (c) => c.json(store.createSkill(c.get('accountId'), await parseJson(c, skillInputSchema)), 201));
  app.put('/api/skills/:id', async (c) => c.json(store.updateSkill(c.get('accountId'), pathId(c, 'id'), await parseJson(c, skillInputSchema))));
  app.delete('/api/skills/:id', (c) => c.json({ ok: store.deleteSkill(c.get('accountId'), pathId(c, 'id')) }));

  /**
   * 从本机的技能目录导入技能。先预览（dryRun）：扫描默认目录和请求里额外给的目录，列出找到的技能；
   * 确认时带上选中的技能目录。附属文件随技能一起导入，超过上限的文件跳过并在结果里说明。
   * 读的是平台所在机器上的文件，所以只有管理员能用。
   */
  app.post('/api/import/skills', async (c) => {
    requireAdmin(c, '从本机导入只有管理员可以用');
    if (!config.allowLocalImport) throw new HttpError(403, '当前部署不允许读取本机文件');
    const body = await parseJson(
      c,
      z.object({
        dryRun: z.boolean().default(true),
        roots: z.array(z.string().min(1).max(1000)).max(10).optional(),
        dirs: z.array(z.string().min(1).max(1000)).max(500).optional(),
      }),
    );
    const accountId = c.get('accountId');
    const roots = [...config.skillRoots, ...(body.roots ?? [])];
    const found = scanSkillRoots(roots);

    if (body.dryRun) {
      const existing = new Set(store.listSkills(accountId).map((s) => s.name));
      // 同名的技能可能在几个目录里都有：记下第一次出现的位置，后面的标成重复
      const firstDirByName = new Map<string, string>();
      return c.json({
        dryRun: true,
        roots: roots.map((dir) => ({ dir: resolve(dir), exists: existsSync(dir) })),
        found: found.length,
        skills: found.map(({ body: text, ...meta }) => {
          const duplicateOf = firstDirByName.get(meta.suggestedName);
          if (!duplicateOf) firstDirByName.set(meta.suggestedName, meta.dir);
          return { ...meta, exists: existing.has(meta.suggestedName), duplicateOf };
        }),
      });
    }

    const wanted = new Set(body.dirs ?? []);
    const imported: Array<{ name: string; dirName: string; fileCount: number; skippedFiles: number }> = [];
    const skipped: Array<{ dir: string; name: string; reason: string }> = [];
    const failed: string[] = [];
    const taken = new Set(store.listSkills(accountId).map((s) => s.name));
    for (const item of found) {
      if (!wanted.has(item.dir)) continue;
      if (item.error) {
        skipped.push({ dir: item.dir, name: item.dirName, reason: item.error });
        continue;
      }
      if (taken.has(item.suggestedName)) {
        skipped.push({ dir: item.dir, name: item.dirName, reason: `平台上已有名为 ${item.suggestedName} 的技能` });
        continue;
      }
      try {
        const { files, skipped: skippedFiles } = readSkillFiles(item.dir);
        store.createSkill(accountId, skillInputSchema.parse({ name: item.suggestedName, description: item.description, body: item.body, enabled: true, files }));
        taken.add(item.suggestedName);
        imported.push({ name: item.suggestedName, dirName: item.dirName, fileCount: files.length, skippedFiles: skippedFiles.length });
      } catch (err) {
        failed.push(`${item.dirName}：${messageOf(err)}`);
      }
    }
    return c.json({ dryRun: false, imported, skipped, failed });
  });

  app.get('/api/knowledge', (c) => c.json(store.listKnowledge(c.get('accountId'))));
  app.get('/api/knowledge/:id', (c) => c.json(store.getKnowledge(c.get('accountId'), pathId(c, 'id'))));
  app.post('/api/knowledge', async (c) => c.json(store.createKnowledge(c.get('accountId'), await parseJson(c, knowledgeInputSchema)), 201));
  app.put('/api/knowledge/:id', async (c) => c.json(store.updateKnowledge(c.get('accountId'), pathId(c, 'id'), await parseJson(c, knowledgeInputSchema))));
  app.delete('/api/knowledge/:id', (c) => c.json({ ok: store.deleteKnowledge(c.get('accountId'), pathId(c, 'id')) }));

  // ---------- 从 DSH 导入（只在平台与本机 agent 同机时可用；仅管理员） ----------

  app.post('/api/import/dsh', async (c) => {
    requireAdmin(c, '从本机导入只有管理员可以用');
    if (!config.allowLocalImport) throw new HttpError(403, '当前部署不允许读取本机文件');
    const body = await parseJson(c, z.object({ dryRun: z.boolean().default(true) }));
    const accountId = c.get('accountId');
    const source = config.dshPaths;
    let sshText: string;
    let dsText: string;
    try {
      sshText = readFileSync(source.ssh!, 'utf8');
      dsText = readFileSync(source.datasource!, 'utf8');
    } catch (err) {
      throw new HttpError(404, `读不到 DSH 的文件（${source.ssh}）：${messageOf(err)}`);
    }
    const ssh = parseDshSshFile(sshText);
    const ds = parseDshDatasourceFile(dsText);
    const existingHosts = new Set(store.listSshHosts(accountId).map((h) => h.alias));
    const existingConns = new Set(store.listDbConnections(accountId).map((x) => x.name));

    const hostsNew = ssh.hosts.filter((h) => !existingHosts.has(h.alias));
    const connsNew = ds.connections.filter((x) => !existingConns.has(x.name));
    const skippedHosts = [
      ...ssh.skipped,
      ...ssh.hosts.filter((h) => existingHosts.has(h.alias)).map((h) => ({ name: h.alias, reason: '平台上已有同名主机' })),
    ];
    const skippedConns = [
      ...ds.skipped,
      ...ds.connections.filter((x) => existingConns.has(x.name)).map((x) => ({ name: x.name, reason: '平台上已有同名连接' })),
    ];

    const imported = { sshHosts: 0, dbConnections: 0 };
    const failed: string[] = [];
    if (!body.dryRun) {
      for (const item of hostsNew) {
        try {
          store.createSshHost(accountId, sshHostInputSchema.parse(item satisfies SshHostInput));
          imported.sshHosts++;
        } catch (err) {
          failed.push(`${item.alias}：${messageOf(err)}`);
        }
      }
      for (const item of connsNew) {
        try {
          store.createDbConnection(accountId, dbConnectionInputSchema.parse(item));
          imported.dbConnections++;
        } catch (err) {
          failed.push(`${item.name}：${messageOf(err)}`);
        }
      }
      if (imported.sshHosts + imported.dbConnections > 0) store.markDshImported(accountId, Date.now());
    }

    return c.json({
      dryRun: body.dryRun,
      source,
      ssh: {
        found: ssh.hosts.length,
        toImport: hostsNew.map((h) => h.alias),
        needsSecret: ssh.needsSecret.filter((alias) => !existingHosts.has(alias)),
        skipped: skippedHosts,
      },
      db: {
        found: ds.connections.length,
        toImport: connsNew.map((x) => x.name),
        missingPassword: ds.missingPassword.filter((name) => !existingConns.has(name)),
        skipped: skippedConns,
      },
      imported,
      failed,
    });
  });

  // ---------- 用户管理（仅内置管理员） ----------

  function needUser(c: Context<AppEnv>): AccountRow {
    const account = store.accountById(pathId(c, 'id'));
    if (!account) throw new HttpError(404, '用户不存在');
    return account;
  }

  const userInfo = (account: AccountRow): UserInfo => {
    const counts = store.counts(account.id);
    return {
      id: account.id,
      username: account.username,
      createdAt: account.created_at,
      isAdmin: account.username === config.adminUser,
      counts: { sshHosts: counts.sshHosts, dbConnections: counts.dbConnections, skills: counts.skills, knowledge: counts.knowledge, devices: counts.devices },
    };
  };

  app.get('/api/users', (c) => {
    requireAdmin(c);
    return c.json(store.listAccounts().map(userInfo));
  });

  app.post('/api/users', async (c) => {
    requireAdmin(c);
    const body = await parseJson(c, userCreateSchema);
    return c.json(userInfo(store.createAccount(body.username, hashPassword(body.password))), 201);
  });

  /** 管理员重置别人的密码。对方已经登录的会话全部失效。 */
  app.put('/api/users/:id/password', async (c) => {
    requireAdmin(c);
    const account = needUser(c);
    if (account.username === config.adminUser) throw new HttpError(400, '内置管理员请在顶栏「修改密码」里改自己的密码');
    const body = await parseJson(c, passwordResetSchema);
    store.setPassword(account.id, hashPassword(body.newPassword));
    store.deleteSessionsOf(account.id);
    return c.json({ ok: true });
  });

  /**
   * 删除用户和它名下的一切：主机、连接、技能、知识、设备，以及设备导出到磁盘上的插件包。
   * 内置管理员不能删。
   */
  app.delete('/api/users/:id', (c) => {
    requireAdmin(c);
    const account = needUser(c);
    if (account.username === config.adminUser) throw new HttpError(400, '内置管理员不能删除');
    const devices = store.listDevices(account.id);
    // 先清磁盘上的插件包：删不掉（比如插件正在运行）时什么都不动，管理员处理后再试
    for (const device of devices) {
      const dirs = exportDirs(config.dataDir, device.platform, device.id);
      try {
        rmSync(dirs.marketDir, { recursive: true, force: true, maxRetries: 2 });
      } catch (err) {
        throw new HttpError(409, `设备 ${device.name} 导出的插件包删不掉：${messageOf(err)}。如果这个插件正在运行，先在 agent 平台里停用它再删除`);
      }
    }
    store.deleteAccount(account.id);
    for (const device of devices) rmSync(exportDirs(config.dataDir, device.platform, device.id).keyPath, { force: true });
    return c.json({ ok: true });
  });

  // ---------- 设备与导出 ----------

  app.get('/api/devices', (c) => c.json(store.listDevices(c.get('accountId'))));

  /** 新建设备默认不授权 SSH 或数据库。 */
  app.post('/api/devices', async (c) => {
    const body = await parseJson(c, deviceInputSchema);
    return c.json(store.createDevice(c.get('accountId'), body), 201);
  });

  app.put('/api/devices/:id', async (c) => {
    const body = await parseJson(c, deviceScopeSchema.partial().extend({ intervalSec: z.number().int().min(30).max(86_400), autoSync: z.boolean() }));
    return c.json(store.updateDevice(c.get('accountId'), pathId(c, 'id'), body));
  });

  /** 重置凭证：旧凭证立刻失效。磁盘上留着旧凭证的文件一并删掉，避免再次导出时带出去。 */
  app.post('/api/devices/:id/rotate', (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const device = store.getDevice(accountId, id);
    if (!device) throw new HttpError(404, '设备不存在');
    store.rotateDeviceKey(accountId, id);
    store.audit(accountId, '重置设备凭证', id);
    const dirs = exportDirs(config.dataDir, device.platform, id);
    rmSync(join(dirs.installDir, 'hub.config.json'), { force: true });
    rmSync(dirs.keyPath, { force: true });
    rmSync(dirs.zipPath, { force: true });
    return c.json({ device: store.getDevice(accountId, id) });
  });

  app.post('/api/devices/:id/revoke', (c) => {
    const id = c.get('accountId');
    const device = store.revokeDevice(id, pathId(c, 'id'));
    store.audit(id, '撤销设备', device.id);
    const dirs = exportDirs(config.dataDir, device.platform, device.id);
    for (const file of [dirs.zipPath, dirs.keyPath, join(dirs.installDir, 'hub.config.json')]) rmSync(file, { force: true });
    return c.json(device);
  });

  /**
   * 删除设备：记录、导出的插件包和留存的同步凭证一起删掉。
   * 已经装到 agent 平台上的插件从此同步失败，需要在那边卸载；平台上维护的主机、数据库等不受影响。
   */
  app.delete('/api/devices/:id', (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const device = store.getDevice(accountId, id);
    if (!device) throw new HttpError(404, '设备不存在');
    const dirs = exportDirs(config.dataDir, device.platform, id);
    // 先清磁盘上的文件：删不掉（比如被占用）时保留记录，用户还能重试
    try {
      rmSync(dirs.marketDir, { recursive: true, force: true, maxRetries: 2 });
    } catch (err) {
      throw new HttpError(409, `导出的插件包删不掉：${messageOf(err)}。如果这个插件正在运行，先在 agent 平台里停用它再删除`);
    }
    store.deleteDevice(accountId, id);
    store.audit(accountId, '删除设备', id);
    rmSync(dirs.keyPath, { force: true });
    return c.json({ ok: true });
  });

  /** 每次导出生成新的一次性激活码，已安装的设备在新激活成功后才失效。 */
  app.post('/api/devices/:id/export', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const device = store.getDevice(accountId, id);
    if (!device) throw new HttpError(404, '设备不存在');
    if (device.revokedAt) throw new HttpError(409, '设备已撤销：请重置凭证或重新创建');
    if (!isLoopbackUrl(config.publicEndpoint) && !config.publicEndpoint.startsWith('https://')) throw new HttpError(400, '远程设备需要 HTTPS 地址');
    // 反向代理可能把请求转到回环地址。仅本地访问本地平台时展示磁盘路径。
    const local = isLoopbackUrl(config.publicEndpoint) && isLoopbackUrl(c.req.url) && isLoopbackUrl(c.req.header('origin') ?? c.req.url);
    const result = exportPlugin({
      local,
      dataDir: config.dataDir,
      pluginBundlePath: config.pluginBundlePath,
      publicEndpoint: config.publicEndpoint,
      device,
      syncKey: store.issueActivation(accountId, id),
    });
    return c.json({ bindCode: result.bindCode, embedded: result.embedded, steps: result.steps, dirs: local ? result.dirs : null });
  });

  /** 再次查看绑定码（同步链接）：从导出目录里留存的凭证取。 */
  app.get('/api/devices/:id/bind-code', (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const device = store.getDevice(accountId, id);
    if (!device) throw new HttpError(404, '设备不存在');
    if (device.revokedAt) throw new HttpError(409, '设备已撤销：请重置凭证后重新导出');
    const syncKey = readExportedSyncKey(exportDirs(config.dataDir, device.platform, id));
    if (!syncKey) throw new HttpError(409, '这台设备还没有导出过，请先点"导出插件"');
    if (!store.validActivation(id, syncKey)) throw new HttpError(409, '激活码已过期或已使用，请重新导出');
    store.audit(accountId, '查看一次性绑定码', id);
    return c.json({ bindCode: bindCodeFor(device, config.publicEndpoint, syncKey), embedded: device.autoSync });
  });

  app.get('/api/devices/:id/download', async (c) => {
    const accountId = c.get('accountId');
    const id = pathId(c, 'id');
    const device = store.getDevice(accountId, id);
    if (!device) throw new HttpError(404, '设备不存在');
    if (device.revokedAt) throw new HttpError(409, '设备已撤销，请先重置凭证');
    const dirs = exportDirs(config.dataDir, device.platform, id);
    c.header('Cache-Control', 'private, no-store');
    const syncKey = readExportedSyncKey(dirs);
    if (!syncKey || !store.validActivation(id, syncKey)) throw new HttpError(409, '激活码已过期或已使用，请重新导出');
    store.audit(accountId, '下载安装包', id);
    if (c.req.query('format') === 'skill') {
      if (!existsSync(config.pluginBundlePath)) throw new HttpError(409, '插件程序尚未打包');
      const bytes = zipInstallSkill({
        device, platform: device.platform, endpoint: config.publicEndpoint, syncKey,
        serverBundle: readFileSync(config.pluginBundlePath),
      });
      c.header('Content-Type', 'application/zip');
      c.header('Content-Disposition', `attachment; filename="install-agent-hub-${device.platform}-${id}.zip"`);
      return c.body(toArrayBuffer(bytes));
    }
    const { zipPath } = dirs;
    if (!existsSync(zipPath)) throw new HttpError(409, '还没有导出过，请先点"导出插件"');
    c.header('Content-Type', 'application/zip');
    c.header('Content-Disposition', `attachment; filename="agent-hub-${id}.zip"`);
    return c.body(toArrayBuffer(new Uint8Array(readFileSync(zipPath))));
  });

  // ---------- 同步接口（设备凭证） ----------

  app.post('/api/sync/:deviceId/activate', (c) => {
    const code = c.req.header('authorization')?.match(/^Bearer (activate_[A-Za-z0-9_-]{43})$/)?.[1];
    if (!code) throw new HttpError(401, '激活码不正确');
    return c.json({ syncKey: store.activate(pathId(c, 'deviceId'), code) });
  });

  function syncDevice(c: Context): { deviceId: string; accountId: string; key: string } {
    const deviceId = pathId(c, 'deviceId');
    const header = c.req.header('authorization') ?? '';
    const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!key) throw new SyncAuthError('缺少同步凭证', 401);
    try {
      syncKeyToBytes(key);
    } catch (err) {
      throw new SyncAuthError(messageOf(err), 401);
    }
    const row = store.deviceByKey(deviceId, key);
    if (!row) throw new SyncAuthError('设备不存在或同步凭证已失效', 401);
    return { deviceId, accountId: row.account_id, key };
  }

  function envelope(c: Context, kind: 'manifest' | 'bundle' | 'target', deviceId: string, key: string, payload: unknown) {
    c.header('Content-Type', 'application/octet-stream');
    c.header('Cache-Control', 'no-store');
    return c.body(toArrayBuffer(sealPayload(kind, deviceId, key, payload)));
  }

  app.get('/api/sync/:deviceId/manifest', (c) => {
    const { deviceId, accountId, key } = syncDevice(c);
    // 插件每次同步都先来问清单，版本没变也会到这一步：这就是设备的心跳
    store.recordHeartbeat(deviceId);
    const counts = store.counts(accountId);
    const targets = store.targets(accountId, store.getDevice(accountId, deviceId)!);
    counts.sshHosts = targets.sshHosts.length;
    counts.dbConnections = targets.dbConnections.length;
    const manifest: SyncManifest = {
      v: store.version(accountId),
      serverTime: Date.now(),
      counts: { sshHosts: counts.sshHosts, dbConnections: counts.dbConnections, skills: counts.skills, knowledge: counts.knowledge },
    };
    return envelope(c, 'manifest', deviceId, key, manifest);
  });

  app.get('/api/sync/:deviceId/bundle', (c) => {
    const { deviceId, accountId, key } = syncDevice(c);
    return envelope(c, 'bundle', deviceId, key, { ...store.bundleFor(accountId, store.getDevice(accountId, deviceId)!), serverTime: Date.now() });
  });

  // 每次连接单独授权，只返回当前目标。拒绝旧安装包使用长期密钥换取连接凭证。
  app.post('/api/sync/:deviceId/target', async (c) => {
    const body = await parseJson(c, z.object({ kind: z.enum(['ssh', 'db']), id: z.string().min(1).max(64) }));
    const { deviceId, accountId, key } = syncDevice(c);
    const device = store.getDevice(accountId, deviceId)!;
    if (!device.activatedAt) throw new HttpError(403, '请重新导出并安装新版客户端');
    const ssh = body.kind === 'ssh';
    const ids = ssh ? device.sshHostIds : device.dbConnectionIds;
    const target = ssh ? store.getSshHost(accountId, body.id) : store.getDbConnection(accountId, body.id);
    if (!target || (ids !== null && !ids.includes(body.id))) {
      store.audit(accountId, '拒绝连接授权', deviceId);
      throw new HttpError(403, '设备未获授权或目标不存在');
    }
    const secret = ssh ? store.sshSecret(accountId, body.id) : { password: store.dbSecret(accountId, body.id) ?? '' };
    store.audit(accountId, ssh ? '获取 SSH 连接凭证' : '获取数据库连接凭证', deviceId + '/' + body.id);
    return envelope(c, 'target', deviceId, key, { ...target, ...secret });
  });

  app.post('/api/sync/:deviceId/ack', async (c) => {
    const { deviceId } = syncDevice(c);
    const ack = (await c.req.json().catch(() => null)) as SyncAck | null;
    if (!ack || typeof ack.v !== 'number' || ack.status !== 'ok' && ack.status !== 'error') throw new HttpError(400, '回执格式不正确');
    if (ack.status === 'ok') store.recordSyncOk(deviceId, ack.v);
    return c.json({ ok: true });
  });

  // ---------- 错误处理 ----------

  app.onError((err, c) => {
    if (err instanceof SyncAuthError) return c.json({ error: err.message }, 401);
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    // StoreError 等业务错误自带 4xx 状态码
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) return c.json({ error: err.message }, status as ContentfulStatusCode);
    console.error(err);
    return c.json({ error: '服务器内部错误' }, 500);
  });

  return app;
}
