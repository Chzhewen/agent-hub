/**
 * 数据库连接、表结构采集、查询执行。
 * 支持 MySQL、Doris（走 MySQL 协议）、PostgreSQL。
 *
 * 只读靠三层保证：连接账号的权限、会话级只读设置、这里的语句校验。
 * 单语句靠驱动保证：MySQL 关闭 multipleStatements，PostgreSQL 每条查询都走扩展协议。
 */
import type { DbEngine, DbSchema, SchemaForeignKey, SchemaTable, TestResult } from '@hub/shared';
import { type FieldPacket, type RowDataPacket, createConnection } from 'mysql2/promise';
import pg from 'pg';
import { applyRowLimit, inspectSql } from './sqlguard.ts';

export interface DbTarget {
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  ssl?: boolean;
  connectTimeoutMs?: number;
}

export interface QueryOptions {
  rowLimit: number;
  readOnly: boolean;
  queryTimeoutSec: number;
  redactColumns: string[];
  /** 结果序列化后的字节上限。 */
  maxBytes?: number;
}

export type Row = unknown[];

export interface QueryResult {
  columns: string[];
  rows: Row[];
  rowCount: number;
  durationMs: number;
  /** 因为行数上限或字节上限而没有全部返回。 */
  truncated: boolean;
  /** 被脱敏的列。 */
  redacted: string[];
  /** 给调用方看的 SQL：最外层原本没有 LIMIT 的查询会标上生效的行数上限。 */
  sql: string;
}

export interface ProbeInfo {
  /** 服务端报告的版本。 */
  version: string;
  /** 按服务端版本识别出的引擎。 */
  engine: DbEngine;
  warnings: string[];
}

export interface DbSession {
  probe(): Promise<ProbeInfo>;
  introspect(): Promise<DbSchema>;
  query(sql: string, opts: QueryOptions): Promise<QueryResult>;
  close(): Promise<void>;
}

/** 语句被防护规则拒绝（不是数据库报错）。 */
export class QueryRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryRejectedError';
  }
}

type RawResult = { rows: unknown[][]; fields: Array<{ name: string }> };
export type ObjectRow = Record<string, unknown>;

/** 驱动的最小抽象，方便用内存数据库做测试。 */
export interface Executor {
  objects(text: string, params?: unknown[]): Promise<ObjectRow[]>;
  rows(text: string): Promise<RawResult>;
  close(): Promise<void>;
}

const DEFAULT_MAX_BYTES = 200_000;
const SYSTEM_SCHEMAS = "'pg_catalog', 'information_schema'";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------- MySQL 协议（MySQL 与 Doris） ----------

export async function openSession(
  target: DbTarget,
  opts: Pick<QueryOptions, 'readOnly' | 'queryTimeoutSec'>,
): Promise<DbSession> {
  return target.engine === 'postgres' ? openPostgres(target, opts) : openMySql(target, opts);
}

async function openMySql(target: DbTarget, opts: Pick<QueryOptions, 'readOnly' | 'queryTimeoutSec'>): Promise<DbSession> {
  const timeoutMs = Math.max(1, opts.queryTimeoutSec) * 1000;
  const conn = await createConnection({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    ssl: target.ssl ? { rejectUnauthorized: false } : undefined,
    connectTimeout: target.connectTimeoutMs ?? 8000,
    multipleStatements: false,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  const executor: Executor = {
    async objects(text, params) {
      const [rows] = await conn.query<RowDataPacket[]>({ sql: text, values: params });
      return rows as unknown as ObjectRow[];
    },
    async rows(text) {
      const [rows, fields] = await conn.query({ sql: text, rowsAsArray: true, timeout: timeoutMs });
      return { rows: rows as unknown[][], fields: (fields as FieldPacket[]).map((f) => ({ name: f.name })) };
    },
    async close() {
      await conn.end().catch(() => conn.destroy());
    },
  };
  const session = await mySqlSessionFromExecutor(executor, target, opts);
  return session;
}

/** 读完服务端版本后按实际引擎配置会话；版本读不到就直接失败。 */
export async function mySqlSessionFromExecutor(
  executor: Executor,
  target: DbTarget,
  opts: Pick<QueryOptions, 'readOnly' | 'queryTimeoutSec'>,
): Promise<DbSession> {
  let version: string;
  try {
    const rows = await executor.objects('SELECT VERSION() AS version');
    version = String(rows[0]?.version ?? '');
  } catch (err) {
    await executor.close().catch(() => undefined);
    throw new Error(`已连上但无法读取服务端版本：${message(err)}`);
  }
  const engine: DbEngine = /doris/i.test(version) ? 'doris' : 'mysql';
  const warnings: string[] = [];
  if (engine !== target.engine) {
    warnings.push(`连接按 ${target.engine} 配置，服务端报告为 ${engine}，已按 ${engine} 处理`);
  }
  try {
    await configureMySql(executor, engine, opts, warnings);
  } catch (err) {
    await executor.close().catch(() => undefined);
    throw err;
  }
  return {
    async probe() {
      return { version, engine, warnings: [...warnings] };
    },
    introspect: () => introspectMySql(executor, target.database, engine, [...warnings]),
    query: (sql, q) => runQuery(executor, engine, sql, q),
    close: () => executor.close(),
  };
}

async function configureMySql(
  executor: Executor,
  engine: DbEngine,
  opts: Pick<QueryOptions, 'readOnly' | 'queryTimeoutSec'>,
  warnings: string[],
): Promise<void> {
  const attempt = async (sql: string, label: string): Promise<boolean> => {
    try {
      await executor.objects(sql);
      return true;
    } catch {
      warnings.push(`${label} 未能启用，已跳过`);
      return false;
    }
  };
  if (engine === 'doris') {
    await attempt(`SET query_timeout = ${Math.max(1, opts.queryTimeoutSec)}`, '查询超时（query_timeout）');
    if (opts.readOnly && !(await attempt('SET SESSION TRANSACTION READ ONLY', '会话只读'))) {
      warnings.push('Doris 上未启用只读事务：只读依赖语句校验与账号权限');
    }
    return;
  }
  if (opts.readOnly) await attempt('SET SESSION TRANSACTION READ ONLY', '会话只读');
  await attempt(`SET SESSION max_execution_time = ${Math.max(1, opts.queryTimeoutSec) * 1000}`, '查询超时（max_execution_time）');
}

const MYSQL_TABLES_SQL = [
  `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`name\`, TABLE_TYPE AS \`type\`, TABLE_ROWS AS \`rows\`, TABLE_COMMENT AS \`comment\`
   FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
  `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`name\`, TABLE_COMMENT AS \`comment\`
   FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
];

const MYSQL_COLUMNS_SQL = [
  `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, COLUMN_NAME AS \`name\`, ORDINAL_POSITION AS \`position\`,
          COLUMN_DEFAULT AS \`default\`, IS_NULLABLE AS \`nullable\`, COLUMN_TYPE AS \`type\`,
          COLUMN_KEY AS \`key\`, EXTRA AS \`extra\`, COLUMN_COMMENT AS \`comment\`
   FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
  `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS \`table\`, COLUMN_NAME AS \`name\`, ORDINAL_POSITION AS \`position\`,
          COLUMN_DEFAULT AS \`default\`, IS_NULLABLE AS \`nullable\`, COLUMN_TYPE AS \`type\`, COLUMN_COMMENT AS \`comment\`
   FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
];

async function introspectMySql(
  executor: Executor,
  database: string,
  engine: DbEngine,
  warnings: string[],
): Promise<DbSchema> {
  let tables: ObjectRow[] = [];
  let columns: ObjectRow[] = [];
  let failure: unknown = null;
  for (let variant = 0; variant < MYSQL_TABLES_SQL.length; variant++) {
    try {
      tables = await executor.objects(MYSQL_TABLES_SQL[variant]!, [database]);
      columns = await executor.objects(MYSQL_COLUMNS_SQL[variant]!, [database]);
      if (variant > 0) warnings.push('服务端的 information_schema 字段不全，已用精简查询采集');
      failure = null;
      break;
    } catch (err) {
      failure = err;
    }
  }
  if (failure) {
    try {
      const viaShow = await introspectViaShow(executor, database);
      tables = viaShow.tables;
      columns = viaShow.columns;
      warnings.push('已改用 SHOW 语句采集表结构');
      failure = null;
    } catch (err) {
      failure = err;
    }
  }
  if (failure) throw new Error(`采集表结构失败：${message(failure)}`);

  const foreignKeys = engine === 'mysql' ? await mySqlForeignKeys(executor, database, warnings) : [];
  return {
    engine,
    database,
    collectedAt: Date.now(),
    tables: buildTables(tables, columns, foreignKeys),
    warnings,
  };
}

const quoteIdent = (name: string) => `\`${name.replace(/`/g, '``')}\``;

/** Doris 等引擎的 information_schema 与 MySQL 差异较大时的退路。 */
async function introspectViaShow(
  executor: Executor,
  database: string,
): Promise<{ tables: ObjectRow[]; columns: ObjectRow[] }> {
  const tableRows = await executor.objects(`SHOW FULL TABLES FROM ${quoteIdent(database)}`);
  const tables: ObjectRow[] = tableRows.map((row) => {
    const values = Object.values(row);
    return {
      schema: database,
      name: String(values[0] ?? ''),
      type: String(values[1] ?? 'BASE TABLE'),
      comment: values.length > 2 ? String(values[2] ?? '') : '',
    };
  });
  const columns: ObjectRow[] = [];
  for (const table of tables.slice(0, 3000)) {
    const colRows = await executor.objects(`SHOW FULL COLUMNS FROM ${quoteIdent(database)}.${quoteIdent(String(table.name))}`);
    for (const c of colRows) {
      columns.push({
        schema: database,
        table: table.name,
        name: c.Field,
        nullable: c.Null,
        type: c.Type,
        key: c.Key ?? '',
        default: c.Default ?? null,
        extra: c.Extra ?? '',
        comment: c.Comment ?? '',
      });
    }
  }
  return { tables, columns };
}

async function mySqlForeignKeys(executor: Executor, database: string, warnings: string[]): Promise<ForeignKeyRow[]> {
  try {
    const rows = await executor.objects(
      `SELECT TABLE_NAME AS \`table\`, CONSTRAINT_NAME AS \`name\`, COLUMN_NAME AS \`column\`,
              REFERENCED_TABLE_NAME AS \`ref_table\`, REFERENCED_COLUMN_NAME AS \`ref_column\`
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY TABLE_NAME, CONSTRAINT_NAME, ORDINAL_POSITION`,
      [database],
    );
    const grouped = new Map<string, ForeignKeyRow>();
    for (const r of rows) {
      const key = `${String(r.table)}.${String(r.name)}`;
      const fk = grouped.get(key) ?? {
        tableSchema: database,
        tableName: String(r.table),
        name: String(r.name),
        columns: [],
        refSchema: database,
        refTable: String(r.ref_table),
        refColumns: [],
      };
      fk.columns.push(String(r.column));
      fk.refColumns.push(String(r.ref_column));
      grouped.set(key, fk);
    }
    return [...grouped.values()];
  } catch {
    warnings.push('未能采集外键');
    return [];
  }
}

// ---------- PostgreSQL ----------

async function openPostgres(target: DbTarget, opts: Pick<QueryOptions, 'readOnly' | 'queryTimeoutSec'>): Promise<DbSession> {
  const client = new pg.Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: target.database,
    ssl: target.ssl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: target.connectTimeoutMs ?? 8000,
    statement_timeout: Math.max(1, opts.queryTimeoutSec) * 1000,
    application_name: 'agent-hub',
  });
  await client.connect();
  try {
    if (opts.readOnly) await execPostgres(client, 'SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
  const executor: Executor = {
    async objects(text, params) {
      return (await execPostgres(client, text, params)).rows as ObjectRow[];
    },
    async rows(text) {
      const res = await execPostgres(client, text, []);
      return { rows: res.rows, fields: res.fields.map((f) => ({ name: f.name })) };
    },
    async close() {
      await client.end().catch(() => undefined);
    },
  };
  const session = postgresSessionFromExecutor(executor, target.database, async () => {
    const rows = await executor.objects('SHOW server_version');
    return { version: String(rows[0]?.server_version ?? ''), engine: 'postgres' as const, warnings: [] };
  });
  return {
    ...session,
    close: () => executor.close(),
  };
}

/** 每条查询都走扩展协议，服务端因此只接受单条语句。 */
async function execPostgres(client: pg.Client, text: string, params?: unknown[]) {
  const config = { text, values: params ?? [], queryMode: 'extended' } as unknown as pg.QueryConfig;
  return client.query(config);
}

export function postgresSessionFromExecutor(
  executor: Executor,
  database: string,
  probe: () => Promise<ProbeInfo>,
): DbSession {
  return {
    probe,
    introspect: async () => introspectPostgres(executor, database),
    query: (sql, q) => runQuery(executor, 'postgres', sql, q),
    close: () => executor.close(),
  };
}

async function introspectPostgres(executor: Executor, database: string): Promise<DbSchema> {
  const scope = `table_schema NOT IN (${SYSTEM_SCHEMAS}) AND table_schema NOT LIKE 'pg_toast%'`;
  const tables = await executor.objects(
    `SELECT table_schema AS "schema", table_name AS "name", table_type AS "type"
     FROM information_schema.tables WHERE ${scope} ORDER BY table_schema, table_name`,
  );
  const rowCounts = await executor.objects(
    `SELECT n.nspname AS "schema", c.relname AS "name", c.reltuples::bigint AS "rows"
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN (${SYSTEM_SCHEMAS}) AND n.nspname NOT LIKE 'pg_toast%'`,
  );
  const rowsByTable = new Map(rowCounts.map((r) => [`${r.schema}.${r.name}`, Number(r.rows)]));
  const columns = await executor.objects(
    `SELECT table_schema AS "schema", table_name AS "table", column_name AS "name", ordinal_position AS "position",
            column_default AS "default", is_nullable AS "nullable", data_type AS "data_type", udt_name AS "udt_name",
            character_maximum_length AS "char_len", numeric_precision AS "precision", numeric_scale AS "scale"
     FROM information_schema.columns WHERE ${scope} ORDER BY table_schema, table_name, ordinal_position`,
  );
  const primaryKeys = await executor.objects(
    `SELECT kcu.table_schema AS "schema", kcu.table_name AS "table", kcu.column_name AS "name"
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON kcu.constraint_schema = tc.constraint_schema AND kcu.constraint_name = tc.constraint_name
     WHERE tc.constraint_type = 'PRIMARY KEY'
       AND kcu.table_schema NOT IN (${SYSTEM_SCHEMAS}) AND kcu.table_schema NOT LIKE 'pg_toast%'`,
  );
  const pkColumns = new Set(primaryKeys.map((r) => `${r.schema}.${r.table}.${r.name}`));
  const comments = await executor.objects(
    `SELECT n.nspname AS "schema", c.relname AS "table", a.attname AS "column", d.description AS "comment"
     FROM pg_description d
     JOIN pg_class c ON c.oid = d.objoid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attribute a ON a.attrelid = d.objoid AND a.attnum = d.objsubid
     WHERE d.classoid = 'pg_class'::regclass AND n.nspname NOT IN (${SYSTEM_SCHEMAS}) AND n.nspname NOT LIKE 'pg_toast%'`,
  );
  const tableComments = new Map<string, string>();
  const columnComments = new Map<string, string>();
  for (const c of comments) {
    const key = `${c.schema}.${c.table}`;
    if (c.column) columnComments.set(`${key}.${c.column}`, String(c.comment ?? ''));
    else tableComments.set(key, String(c.comment ?? ''));
  }
  // attname 是 name 类型，聚合出来是 name[]：pg 驱动不认识这种数组、会当成字符串返回，所以显式转成 text[]
  const fkRows = await executor.objects(
    `SELECT con.conname AS "name", ns.nspname AS "table_schema", rel.relname AS "table_name",
            ARRAY_AGG(att.attname::text ORDER BY ord.n) AS "columns",
            ref_ns.nspname AS "ref_schema", ref_rel.relname AS "ref_table", con.confkey AS "ref_attnums", ref_rel.oid AS "ref_oid",
            (SELECT ARRAY_AGG(a.attname::text ORDER BY k.ord)
               FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
               JOIN pg_attribute a ON a.attrelid = ref_rel.oid AND a.attnum = k.attnum) AS "ref_columns"
     FROM pg_constraint con
     JOIN unnest(con.conkey) WITH ORDINALITY AS ord(attnum, n) ON true
     JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = ord.attnum
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     JOIN pg_class ref_rel ON ref_rel.oid = con.confrelid
     JOIN pg_namespace ref_ns ON ref_ns.oid = ref_rel.relnamespace
     WHERE con.contype = 'f' AND ns.nspname NOT IN (${SYSTEM_SCHEMAS})
     GROUP BY con.conname, con.conrelid, con.confkey, ns.nspname, rel.relname, ref_ns.nspname, ref_rel.relname, ref_rel.oid`,
  );
  const foreignKeys: ForeignKeyRow[] = fkRows.map((r) => ({
    tableSchema: String(r.table_schema),
    tableName: String(r.table_name),
    name: String(r.name),
    columns: (r.columns as unknown[] | null ?? []).map(String),
    refSchema: String(r.ref_schema),
    refTable: String(r.ref_table),
    refColumns: (r.ref_columns as unknown[] | null ?? []).map(String),
  }));

  const normalizedTables = tables.map((t) => {
    const key = `${t.schema}.${t.name}`;
    const rows = rowsByTable.get(key);
    return {
      schema: t.schema,
      name: t.name,
      type: t.type,
      comment: tableComments.get(key) ?? '',
      rows: rows !== undefined && rows >= 0 ? rows : null,
    };
  });
  const normalizedColumns = columns.map((c) => {
    const type =
      c.data_type === 'USER-DEFINED'
        ? String(c.udt_name)
        : c.char_len !== null && c.char_len !== undefined
          ? `${String(c.data_type)}(${String(c.char_len)})`
          : c.data_type === 'numeric' || c.data_type === 'decimal'
            ? `${String(c.data_type)}(${String(c.precision)},${String(c.scale)})`
            : String(c.data_type);
    return {
      schema: c.schema,
      table: c.table,
      name: c.name,
      position: c.position,
      type,
      nullable: c.nullable === 'YES',
      default: c.default === null || c.default === undefined ? null : String(c.default),
      key: pkColumns.has(`${String(c.schema)}.${String(c.table)}.${String(c.name)}`) ? 'PRI' : '',
      extra: '',
      comment: columnComments.get(`${String(c.schema)}.${String(c.table)}.${String(c.name)}`) ?? '',
    };
  });
  return {
    engine: 'postgres',
    database,
    collectedAt: Date.now(),
    tables: buildTables(normalizedTables, normalizedColumns, foreignKeys),
    warnings: [],
  };
}

// ---------- 组装表结构 ----------

interface ForeignKeyRow extends SchemaForeignKey {
  tableSchema: string;
  tableName: string;
}

function buildTables(tables: ObjectRow[], columns: ObjectRow[], foreignKeys: ForeignKeyRow[]): SchemaTable[] {
  const byKey = new Map<string, SchemaTable>();
  for (const t of tables) {
    const schema = String(t.schema ?? '');
    const name = String(t.name ?? '');
    const type = String(t.type ?? 'BASE TABLE').toUpperCase();
    const rawRows = t.rows;
    const rows = typeof rawRows === 'number' && Number.isFinite(rawRows) && rawRows >= 0 ? Math.round(rawRows) : null;
    byKey.set(`${schema}.${name}`, {
      schema,
      name,
      type: type.includes('VIEW') ? 'view' : 'table',
      comment: String(t.comment ?? ''),
      note: '',
      rows,
      columns: [],
      foreignKeys: [],
    });
  }
  const sorted = [...columns].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
  for (const c of sorted) {
    const table = byKey.get(`${String(c.schema)}.${String(c.table)}`);
    if (!table) continue;
    table.columns.push({
      name: String(c.name ?? ''),
      type: String(c.type ?? ''),
      nullable: c.nullable === true || c.nullable === 'YES',
      default: c.default === null || c.default === undefined ? null : String(c.default),
      key: String(c.key ?? ''),
      extra: String(c.extra ?? ''),
      comment: String(c.comment ?? ''),
      note: '',
    });
  }
  for (const fk of foreignKeys) {
    const table = byKey.get(`${fk.tableSchema}.${fk.tableName}`);
    if (!table) continue;
    table.foreignKeys.push({
      name: fk.name,
      columns: fk.columns,
      refSchema: fk.refSchema,
      refTable: fk.refTable,
      refColumns: fk.refColumns,
    });
  }
  return [...byKey.values()];
}

// ---------- 测试、采集、查询的便捷入口 ----------

export async function dbTest(target: DbTarget): Promise<TestResult> {
  const started = Date.now();
  let session: DbSession | null = null;
  try {
    session = await openSession(target, { readOnly: true, queryTimeoutSec: 10 });
    const info = await session.probe();
    const label = info.engine === 'postgres' ? 'PostgreSQL' : info.engine === 'doris' ? 'Doris' : 'MySQL';
    return {
      ok: true,
      at: started,
      durationMs: Date.now() - started,
      message: `连接成功：${label} ${info.version}`.trim(),
      detail: info.warnings.length ? info.warnings.join('；') : undefined,
    };
  } catch (err) {
    return { ok: false, at: started, durationMs: Date.now() - started, message: message(err) };
  } finally {
    await session?.close().catch(() => undefined);
  }
}

export async function dbIntrospect(target: DbTarget): Promise<DbSchema> {
  const session = await openSession(target, { readOnly: true, queryTimeoutSec: 60 });
  try {
    const info = await session.probe();
    const schema = await session.introspect();
    return { ...schema, engine: info.engine, warnings: [...info.warnings, ...schema.warnings] };
  } finally {
    await session.close().catch(() => undefined);
  }
}

export async function dbQuery(target: DbTarget, sql: string, opts: QueryOptions): Promise<QueryResult> {
  const session = await openSession(target, opts);
  try {
    return await session.query(sql, opts);
  } finally {
    await session.close().catch(() => undefined);
  }
}

async function runQuery(executor: Executor, engine: DbEngine, sql: string, opts: QueryOptions): Promise<QueryResult> {
  const verdict = inspectSql(engine, sql, opts.readOnly);
  if (!verdict.ok) throw new QueryRejectedError(verdict.reason ?? '语句被拒绝');
  const isQuery = verdict.kind === 'select' || verdict.kind === 'with';
  // 最外层没有 LIMIT 时多取一行，用来判断结果有没有被截断；对外展示的 SQL 标的是生效的行数上限
  const executedSql = isQuery ? applyRowLimit(sql, verdict.kind, opts.rowLimit + 1, engine) : sql;
  const shownSql = isQuery ? applyRowLimit(sql, verdict.kind, opts.rowLimit, engine) : sql;
  const started = Date.now();
  let raw: RawResult;
  try {
    raw = await executor.rows(executedSql);
  } catch (err) {
    throw new Error(`查询失败：${message(err)}`);
  }
  return shapeRows(raw, { sql: shownSql, opts, started });
}

/** 把驱动返回的行整理成 JSON 友好的形态：脱敏、行数与字节上限。 */
export function shapeRows(raw: RawResult, ctx: { sql: string; opts: QueryOptions; started: number }): QueryResult {
  const columns = raw.fields.map((f) => f.name);
  const wanted = new Set(ctx.opts.redactColumns.map((c) => c.toLowerCase()));
  const redactIndex = new Map<number, string>();
  columns.forEach((c, i) => {
    if (wanted.has(c.toLowerCase())) redactIndex.set(i, c);
  });
  const redacted = new Set<string>();
  const maxBytes = ctx.opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const rows: Row[] = [];
  let bytes = 0;
  let truncated = raw.rows.length > ctx.opts.rowLimit;
  for (const row of raw.rows.slice(0, ctx.opts.rowLimit)) {
    const shaped: Row = (Array.isArray(row) ? row : columns.map((c) => (row as ObjectRow)[c])).map((v, i) => {
      if (redactIndex.has(i)) {
        redacted.add(redactIndex.get(i)!);
        return v === null || v === undefined ? null : REDACTED;
      }
      return normalizeValue(v);
    });
    bytes += JSON.stringify(shaped).length;
    if (rows.length > 0 && bytes > maxBytes) {
      truncated = true;
      break;
    }
    rows.push(shaped);
  }
  return {
    columns,
    rows,
    rowCount: rows.length,
    durationMs: Date.now() - ctx.started,
    truncated,
    redacted: [...redacted],
    sql: ctx.sql,
  };
}

const REDACTED = '[REDACTED]';

export function normalizeValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) {
    return value.length <= 64 ? `0x${value.toString('hex')}` : `0x${value.subarray(0, 64).toString('hex')}…（${value.length} 字节）`;
  }
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = normalizeValue(v);
    return out;
  }
  return value;
}
