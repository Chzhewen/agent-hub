import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  QueryRejectedError,
  mySqlSessionFromExecutor,
  postgresSessionFromExecutor,
  shapeRows,
  type Executor,
  type ObjectRow,
} from '../src/db.ts';

// ---------- PostgreSQL：内存里的真实内核 ----------

let pg: PGlite;
let pgSession: ReturnType<typeof postgresSessionFromExecutor>;

function pgliteExecutor(db: PGlite): Executor {
  return {
    async objects(text, params) {
      return (await db.query(text, params as unknown[])).rows as ObjectRow[];
    },
    async rows(text) {
      const res = await db.query(text);
      return { rows: res.rows.map((r) => Object.values(r as Record<string, unknown>)), fields: res.fields.map((f) => ({ name: f.name })) };
    },
    async close() {},
  };
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE public.users (
      id serial PRIMARY KEY,
      name varchar(64) NOT NULL,
      email text,
      balance numeric(12,2),
      password_hash text,
      tags text[]
    );
    COMMENT ON TABLE public.users IS '用户';
    COMMENT ON COLUMN public.users.email IS '登录邮箱';
    CREATE TABLE public.orders (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id int NOT NULL REFERENCES public.users(id),
      amount numeric(14,2) NOT NULL
    );
    CREATE TABLE public.order_items (order_id bigint, sku text, PRIMARY KEY (order_id, sku));
    CREATE TABLE public.composite_ref (
      order_id bigint, sku text, FOREIGN KEY (order_id, sku) REFERENCES public.order_items(order_id, sku)
    );
    CREATE VIEW public.v_users AS SELECT id, name FROM public.users;
    CREATE SCHEMA analytics;
    CREATE TABLE analytics.events (id int);
    INSERT INTO public.users (name, email, balance, password_hash, tags) VALUES
      ('a', 'a@example.com', 12.50, 'hash-a', '{vip}'),
      ('b', 'b@example.com', 9, 'hash-b', NULL);
    INSERT INTO public.orders (user_id, amount) VALUES (1, 100), (2, 200);
    INSERT INTO public.order_items VALUES (1, 'sku-1');
    INSERT INTO public.composite_ref VALUES (1, 'sku-1');
  `);
  pgSession = postgresSessionFromExecutor(pgliteExecutor(pg), 'hub', async () => ({
    version: '17-pglite',
    engine: 'postgres',
    warnings: [],
  }));
});

afterAll(async () => {
  await pg?.close();
});

describe('PostgreSQL 表结构采集', () => {
  it('采到表、视图、字段类型、可空、主键、注释与行数估算', async () => {
    const schema = await pgSession.introspect();
    expect(schema.engine).toBe('postgres');
    const users = schema.tables.find((t) => t.schema === 'public' && t.name === 'users');
    expect(users).toMatchObject({ type: 'table', comment: '用户' });
    expect(users!.columns.map((c) => [c.name, c.type, c.nullable, c.key, c.comment])).toEqual([
      ['id', 'integer', false, 'PRI', ''],
      ['name', 'character varying(64)', false, '', ''],
      ['email', 'text', true, '', '登录邮箱'],
      ['balance', 'numeric(12,2)', true, '', ''],
      ['password_hash', 'text', true, '', ''],
      ['tags', 'ARRAY', true, '', ''],
    ]);
    const view = schema.tables.find((t) => t.name === 'v_users');
    expect(view?.type).toBe('view');
    const events = schema.tables.find((t) => t.schema === 'analytics' && t.name === 'events');
    expect(events).toBeDefined();
    // 系统表不会被带进来
    expect(schema.tables.some((t) => t.schema === 'pg_catalog')).toBe(false);
  });

  it('外键按约束归组，复合外键的列顺序正确', async () => {
    const schema = await pgSession.introspect();
    const orders = schema.tables.find((t) => t.name === 'orders')!;
    expect(orders.foreignKeys).toEqual([
      expect.objectContaining({ columns: ['user_id'], refSchema: 'public', refTable: 'users', refColumns: ['id'] }),
    ]);
    const composite = schema.tables.find((t) => t.name === 'composite_ref')!;
    expect(composite.foreignKeys).toEqual([
      expect.objectContaining({ columns: ['order_id', 'sku'], refTable: 'order_items', refColumns: ['order_id', 'sku'] }),
    ]);
  });
});

describe('PostgreSQL 查询', () => {
  const opts = { rowLimit: 50, readOnly: true, queryTimeoutSec: 10, redactColumns: [] as string[] };

  it('正常查询返回列名和行', async () => {
    const result = await pgSession.query('SELECT id, name, email FROM public.users ORDER BY id', opts);
    expect(result.columns).toEqual(['id', 'name', 'email']);
    expect(result.rows).toEqual([[1, 'a', 'a@example.com'], [2, 'b', 'b@example.com']]);
    expect(result.truncated).toBe(false);
    expect(result.sql).toContain('LIMIT 50');
  });

  it('没有 LIMIT 的查询被补上行数上限；结果不全时会标明', async () => {
    const result = await pgSession.query('SELECT n FROM generate_series(1, 1000) AS g(n)', { ...opts, rowLimit: 7 });
    expect(result.rowCount).toBe(7);
    expect(result.truncated).toBe(true);
    // 正好 7 行时不应该被标成截断
    const exact = await pgSession.query('SELECT n FROM generate_series(1, 7) AS g(n)', { ...opts, rowLimit: 7 });
    expect(exact.rowCount).toBe(7);
    expect(exact.truncated).toBe(false);
    // 语句自带 LIMIT 时不改动它
    const own = await pgSession.query('SELECT n FROM generate_series(1, 1000) AS g(n) LIMIT 3', { ...opts, rowLimit: 7 });
    expect(own.rowCount).toBe(3);
    expect(own.truncated).toBe(false);
  });

  it('只读连接拒绝写语句与数据修改型 CTE', async () => {
    await expect(pgSession.query("UPDATE public.users SET name = 'x'", opts)).rejects.toBeInstanceOf(QueryRejectedError);
    await expect(pgSession.query('WITH d AS (DELETE FROM public.users RETURNING *) SELECT * FROM d', opts)).rejects.toBeInstanceOf(QueryRejectedError);
    await expect(pgSession.query('SELECT 1; SELECT 2', opts)).rejects.toThrow(/一条语句/);
    await expect(pgSession.query("SELECT 'unterminated", opts)).rejects.toThrow(/没有闭合/);
    await expect(pgSession.query('SELECT pg_sleep(10)', opts)).rejects.toThrow(/PG_SLEEP/);
  });

  it('EXPLAIN 与 SHOW 类语句放行', async () => {
    const plan = await pgSession.query('EXPLAIN SELECT * FROM public.users', opts);
    expect(plan.columns).toContain('QUERY PLAN');
    // PostgreSQL 里 # 是按位异或，不是注释
    const xor = await pgSession.query('SELECT id # 1 AS flipped FROM public.users ORDER BY id', opts);
    expect(xor.rows).toEqual([[0], [3]]);
  });

  it('数据库本身的报错原样带回', async () => {
    await expect(pgSession.query('SELECT * FROM public.nope', opts)).rejects.toThrow(/查询失败/);
  });

  it('敏感列脱敏', async () => {
    const result = await pgSession.query('SELECT name, password_hash FROM public.users ORDER BY id', { ...opts, redactColumns: ['PASSWORD_HASH'] });
    expect(result.rows).toEqual([['a', '[REDACTED]'], ['b', '[REDACTED]']]);
    expect(result.redacted).toEqual(['password_hash']);
  });
});

describe('PostgreSQL 只读会话由服务端保证', () => {
  it('开启只读后，绕过语句校验的直接写入也会被数据库拒绝', async () => {
    const db = new PGlite();
    try {
      await db.exec('CREATE TABLE t (id int)');
      await db.exec('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
      await expect(db.query('INSERT INTO t VALUES (1)')).rejects.toThrow(/read-only transaction/);
    } finally {
      await db.close();
    }
  });
});

// ---------- MySQL 协议：用假执行器验证映射与降级逻辑 ----------

interface FakeMySqlOptions {
  version?: string;
  failFullIntrospection?: boolean;
  failVersion?: boolean;
}

function fakeMySql(options: FakeMySqlOptions = {}): { executor: Executor; log: string[] } {
  const log: string[] = [];
  return {
    log,
    executor: {
      async objects(text) {
        const head = text.trim().split('\n')[0]!;
        log.push(head);
        if (/SELECT VERSION\(\)/.test(text)) {
          if (options.failVersion) throw new Error('lost connection');
          return [{ version: options.version ?? '8.0.36' }];
        }
        if (/^SET /.test(text)) return [];
        if (/FROM information_schema\.TABLES/.test(text)) {
          if (options.failFullIntrospection && /TABLE_ROWS/.test(text)) throw new Error('Unknown column TABLE_ROWS');
          return [
            { schema: 'shop', name: 'orders', type: 'BASE TABLE', ...(/TABLE_ROWS/.test(text) ? { rows: 120 } : {}), comment: '订单' },
            { schema: 'shop', name: 'v_orders', type: 'VIEW', comment: '' },
          ];
        }
        if (/FROM information_schema\.COLUMNS/.test(text)) {
          if (options.failFullIntrospection && /COLUMN_KEY/.test(text)) throw new Error('Unknown column COLUMN_KEY');
          return [
            { schema: 'shop', table: 'orders', name: 'id', position: 1, nullable: 'NO', type: 'bigint', key: 'PRI', extra: 'auto_increment', default: null, comment: '' },
            { schema: 'shop', table: 'orders', name: 'user_id', position: 2, nullable: 'NO', type: 'int', key: 'MUL', extra: '', default: null, comment: '下单用户' },
          ];
        }
        if (/KEY_COLUMN_USAGE/.test(text)) {
          return [{ table: 'orders', name: 'fk_orders_user', column: 'user_id', ref_table: 'users', ref_column: 'id' }];
        }
        throw new Error(`意外的查询：${head}`);
      },
      async rows(text) {
        log.push(text);
        return { rows: [[1, 'a'], [2, 'b']], fields: [{ name: 'id' }, { name: 'name' }] };
      },
      async close() {
        log.push('CLOSE');
      },
    },
  };
}

const target = { engine: 'mysql' as const, host: 'h', port: 3306, database: 'shop', user: 'ro' };
const sessionOpts = { readOnly: true, queryTimeoutSec: 20 };

describe('MySQL 协议会话', () => {
  it('先设只读与超时，再按 MySQL 采集表结构与外键', async () => {
    const { executor, log } = fakeMySql();
    const session = await mySqlSessionFromExecutor(executor, target, sessionOpts);
    expect((await session.probe()).engine).toBe('mysql');
    expect(log.slice(0, 3)).toEqual([
      'SELECT VERSION() AS version',
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 20000',
    ]);
    const schema = await session.introspect();
    expect(schema.tables.map((t) => [t.name, t.type, t.rows, t.comment])).toEqual([
      ['orders', 'table', 120, '订单'],
      ['v_orders', 'view', null, ''],
    ]);
    expect(schema.tables[0]!.columns.map((c) => [c.name, c.key, c.comment])).toEqual([
      ['id', 'PRI', ''],
      ['user_id', 'MUL', '下单用户'],
    ]);
    expect(schema.tables[0]!.foreignKeys).toEqual([
      { name: 'fk_orders_user', columns: ['user_id'], refSchema: 'shop', refTable: 'users', refColumns: ['id'] },
    ]);
  });

  it('服务端是 Doris 时按 Doris 处理：设 query_timeout、不查外键、给出提示', async () => {
    const { executor, log } = fakeMySql({ version: '5.7.99-Doris-2.1.7' });
    const session = await mySqlSessionFromExecutor(executor, target, sessionOpts);
    const info = await session.probe();
    expect(info.engine).toBe('doris');
    expect(info.warnings.join('|')).toMatch(/服务端报告为 doris/);
    expect(log.some((l) => l.startsWith('SET query_timeout = 20'))).toBe(true);
    expect(log.some((l) => l.startsWith('SET SESSION max_execution_time'))).toBe(false);
    await session.introspect();
    expect(log.some((l) => /KEY_COLUMN_USAGE/.test(l))).toBe(false);
  });

  it('information_schema 字段不全时降级到精简查询并提示', async () => {
    const { executor } = fakeMySql({ failFullIntrospection: true });
    const session = await mySqlSessionFromExecutor(executor, target, sessionOpts);
    const schema = await session.introspect();
    expect(schema.warnings.join('|')).toMatch(/精简查询/);
    expect(schema.tables[0]!.rows).toBeNull();
  });

  it('读不到版本时关闭连接并报错', async () => {
    const { executor, log } = fakeMySql({ failVersion: true });
    await expect(mySqlSessionFromExecutor(executor, target, sessionOpts)).rejects.toThrow(/无法读取服务端版本/);
    expect(log).toContain('CLOSE');
  });

  it('查询走防护：只读拒绝写语句，补 LIMIT', async () => {
    const { executor, log } = fakeMySql();
    const session = await mySqlSessionFromExecutor(executor, target, sessionOpts);
    const result = await session.query('SELECT id, name FROM users', { rowLimit: 7, readOnly: true, queryTimeoutSec: 5, redactColumns: [] });
    expect(result.rows).toEqual([[1, 'a'], [2, 'b']]);
    // 多取一行用来判断是否截断，所以实际执行的是 LIMIT 8
    expect(log.at(-1)).toBe('SELECT id, name FROM users\nLIMIT 8');
    await expect(session.query('DELETE FROM users', { rowLimit: 7, readOnly: true, queryTimeoutSec: 5, redactColumns: [] })).rejects.toBeInstanceOf(QueryRejectedError);
  });
});

describe('结果整形', () => {
  const opts = { rowLimit: 3, readOnly: true, queryTimeoutSec: 5, redactColumns: ['secret'] };
  const fields = [{ name: 'id' }, { name: 'secret' }, { name: 'at' }];

  it('超过行数上限时截断并标记', () => {
    const result = shapeRows({ rows: [[1, 'a', 1], [2, 'b', 2], [3, 'c', 3], [4, 'd', 4]], fields }, { sql: 'x', opts, started: Date.now() });
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it('按列名脱敏，Date 与 Buffer 转成可读值', () => {
    const at = new Date(Date.UTC(2026, 0, 2));
    const result = shapeRows({ rows: [[1, 's3', at, Buffer.from([1, 2])], [2, null, null, null]], fields: [...fields, { name: 'raw' }] }, { sql: 'x', opts, started: Date.now() });
    expect(result.rows[0]).toEqual([1, '[REDACTED]', '2026-01-02T00:00:00.000Z', '0x0102']);
    expect(result.rows[1]).toEqual([2, null, null, null]);
    expect(result.redacted).toEqual(['secret']);
  });

  it('超过字节上限时停止返回后续行', () => {
    const big = 'y'.repeat(600);
    const rows = Array.from({ length: 10 }, (_, i) => [i, 's', big]);
    const result = shapeRows({ rows, fields }, { sql: 'x', opts: { ...opts, rowLimit: 10, maxBytes: 1500 }, started: Date.now() });
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBeLessThan(10);
    expect(result.rowCount).toBeGreaterThan(0);
  });

  it('驱动返回对象行时按列顺序转成数组', () => {
    const result = shapeRows({ rows: [{ id: 9, secret: 'z', at: 0 } as unknown as unknown[]], fields }, { sql: 'x', opts, started: Date.now() });
    expect(result.rows).toEqual([[9, '[REDACTED]', 0]]);
  });
});
