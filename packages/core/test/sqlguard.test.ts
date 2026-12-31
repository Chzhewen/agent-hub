import { describe, expect, it } from 'vitest';
import { applyRowLimit, hasTopLevelLimit, inspectSql, splitTrailingTrivia, tokenizeSql } from '../src/sqlguard.ts';

const ok = (engine: 'mysql' | 'doris' | 'postgres', sql: string, readOnly = true) => inspectSql(engine, sql, readOnly).ok;
const why = (engine: 'mysql' | 'doris' | 'postgres', sql: string) => inspectSql(engine, sql, true).reason;

describe('只读判定', () => {
  it.each([
    'SELECT 1',
    'select * from t where a > 1',
    'SELECT a, b FROM s.t ORDER BY a DESC',
    'WITH x AS (SELECT 1 AS a) SELECT * FROM x',
    'SHOW TABLES',
    'show create table t',
    'DESC t',
    'DESCRIBE t',
    'EXPLAIN SELECT * FROM t',
    'EXPLAIN ANALYZE SELECT * FROM t',
    'EXPLAIN (VERBOSE, COSTS) SELECT 1',
    'TABLE t',
    'VALUES (1), (2)',
    'SELECT * FROM t;',
    '  \n SELECT /* hint */ 1  ',
    "SELECT 'it''s fine', \"a;b\" FROM t",
    'SELECT `update` FROM `delete`',
  ])('放行只读语句：%s', (sql) => {
    expect(ok('mysql', sql)).toBe(true);
    expect(ok('postgres', sql)).toBe(true);
    expect(ok('doris', sql)).toBe(true);
  });

  it.each([
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    "DELETE FROM t WHERE 1=1; --'",
    'DROP TABLE t',
    'TRUNCATE TABLE t',
    'INSERT INTO t VALUES (1)',
    'CREATE TABLE x (a int)',
    'ALTER TABLE t ADD c int',
    'GRANT ALL ON *.* TO x',
    'SET GLOBAL x = 1',
    'CALL p()',
    'LOAD DATA INFILE "/etc/passwd" INTO TABLE t',
    'HANDLER t OPEN',
    "SELECT 'C:\\'; DROP TABLE t; --'",
    "SELECT 'it\\'s'; DROP TABLE t",
  ])('拒绝写语句与伪装成查询的写语句：%s', (sql) => {
    expect(ok('mysql', sql)).toBe(false);
    expect(ok('postgres', sql)).toBe(false);
  });

  it('MySQL 系要求 -- 后面有空白才算注释', () => {
    expect(ok('mysql', 'SELECT 1 --x; DROP TABLE t')).toBe(false);
    expect(ok('doris', 'SELECT 1 --x; DROP TABLE t')).toBe(false);
    expect(ok('mysql', 'SELECT 1 -- note; DROP TABLE t')).toBe(true);
    expect(ok('mysql', 'SELECT 1 -- note\n; DROP TABLE t')).toBe(false);
    expect(ok('postgres', 'SELECT 1 --x; DROP TABLE t')).toBe(true);
  });

  it('只读模式拦截藏在查询里的写操作', () => {
    expect(why('mysql', 'SELECT 1; DROP TABLE t')).toMatch(/一条语句/);
    expect(why('mysql', 'SELECT * FROM t; SELECT 2')).toMatch(/一条语句/);
    expect(why('postgres', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d')).toMatch(/DELETE/);
    expect(why('mysql', 'SELECT * FROM t FOR UPDATE')).toMatch(/FOR UPDATE/);
    expect(why('mysql', 'SELECT * FROM t lock in share mode')).toMatch(/LOCK IN/);
    expect(why('mysql', "SELECT * FROM t INTO OUTFILE '/tmp/x'")).toMatch(/INTO OUTFILE/);
    expect(why('mysql', 'SELECT SLEEP(100)')).toMatch(/SLEEP/);
    expect(why('postgres', 'SELECT pg_sleep(100)')).toMatch(/PG_SLEEP/);
    expect(why('mysql', 'SELECT BENCHMARK(1e9, md5(1))')).toMatch(/BENCHMARK/);
    expect(why('postgres', "SELECT pg_read_file('/etc/passwd')")).toMatch(/PG_READ_FILE/);
    expect(why('mysql', 'SELECT LOAD_FILE("/etc/passwd")')).toMatch(/LOAD_FILE/);
    expect(why('postgres', 'SELECT * FROM t FOR SHARE')).toMatch(/FOR SHARE/);
    expect(why('mysql', 'SELECT * FROM a UNION SELECT * FROM b INTO @x')).toMatch(/INTO/);
  });

  it('字符串和引用标识符里的关键字不算数', () => {
    expect(ok('mysql', "SELECT 'drop table t; update x' AS note")).toBe(true);
    expect(ok('mysql', 'SELECT "delete" FROM t')).toBe(true);
    expect(ok('mysql', 'SELECT update_time, delete_flag FROM t')).toBe(true);
    expect(ok('postgres', "SELECT data #>> '{a;b}' FROM t")).toBe(true);
    expect(ok('postgres', "SELECT $$; DROP TABLE t;$$")).toBe(true);
    expect(ok('postgres', "SELECT $tag$ it's ; delete $tag$")).toBe(true);
  });

  it('MySQL 系把 # 当注释，PostgreSQL 不当', () => {
    expect(ok('mysql', 'SELECT 1 # ; drop table t')).toBe(true);
    expect(ok('postgres', 'SELECT 1 # ; drop table t')).toBe(false);
  });

  it('没闭合的字符串、注释一律拒绝', () => {
    expect(why('mysql', "SELECT 'unterminated")).toMatch(/没有闭合/);
    expect(why('mysql', 'SELECT 1 /* never closed')).toMatch(/没有闭合/);
    expect(why('postgres', 'SELECT $$abc')).toMatch(/没有闭合/);
    expect(why('mysql', '')).toMatch(/为空/);
    expect(why('mysql', '   ;  ')).toMatch(/无法识别|为空/);
  });

  it('可写连接放行常见写语句，但仍不给存储过程和授权', () => {
    expect(ok('mysql', 'UPDATE t SET a = 1', false)).toBe(true);
    expect(ok('mysql', 'INSERT INTO t (a) VALUES (1)', false)).toBe(true);
    expect(ok('mysql', 'CREATE TABLE x (a int)', false)).toBe(true);
    expect(ok('mysql', 'UPDATE t SET a = 1; DROP TABLE t', false)).toBe(false);
    expect(ok('mysql', 'CALL p()', false)).toBe(false);
    expect(ok('mysql', 'GRANT ALL ON *.* TO x', false)).toBe(false);
    expect(why('mysql', 'DELETE FROM t')).toMatch(/只读/);
  });

  it('判定函数调用而不是同名列', () => {
    expect(ok('mysql', 'SELECT sleep_seconds FROM t')).toBe(true);
    expect(why('mysql', 'SELECT sleep (10)')).toMatch(/SLEEP/);
  });
});

describe('行数上限', () => {
  it('最外层没有 LIMIT 时补上', () => {
    expect(applyRowLimit('SELECT * FROM t', 'select', 100, 'mysql')).toBe('SELECT * FROM t\nLIMIT 100');
    expect(applyRowLimit('SELECT * FROM t;', 'select', 100, 'mysql')).toBe('SELECT * FROM t\nLIMIT 100');
    expect(applyRowLimit('WITH x AS (SELECT 1) SELECT * FROM x', 'with', 50, 'postgres')).toBe('WITH x AS (SELECT 1) SELECT * FROM x\nLIMIT 50');
  });

  it('最外层已有 LIMIT 时不动；子查询里的 LIMIT 不算', () => {
    expect(applyRowLimit('SELECT * FROM t LIMIT 5', 'select', 100, 'mysql')).toBe('SELECT * FROM t LIMIT 5');
    expect(hasTopLevelLimit('SELECT * FROM (SELECT * FROM t LIMIT 1) x', 'mysql')).toBe(false);
    expect(applyRowLimit('SELECT * FROM (SELECT * FROM t LIMIT 1) x', 'select', 100, 'mysql')).toContain('\nLIMIT 100');
  });

  it('LIMIT 插在尾随注释之前', () => {
    expect(applyRowLimit('SELECT * FROM t -- all rows', 'select', 10, 'mysql')).toBe('SELECT * FROM t\nLIMIT 10\n-- all rows');
    expect(applyRowLimit('SELECT * FROM t /* note */ ;', 'select', 10, 'mysql')).toBe('SELECT * FROM t\nLIMIT 10\n/* note */');
  });

  it('非查询语句不加 LIMIT', () => {
    expect(applyRowLimit('SHOW TABLES', 'show', 10, 'mysql')).toBe('SHOW TABLES');
    expect(applyRowLimit('DESC t', 'describe', 10, 'mysql')).toBe('DESC t');
  });
});

describe('分词与尾部处理', () => {
  it('记录括号深度', () => {
    const { tokens } = tokenizeSql('SELECT a FROM (SELECT b FROM (SELECT c) y) x LIMIT 1');
    const limits = tokens.filter((t) => t.value.toUpperCase() === 'LIMIT');
    expect(limits).toHaveLength(1);
    expect(limits[0]!.depth).toBe(0);
  });

  it('splitTrailingTrivia 摘掉分号和注释', () => {
    expect(splitTrailingTrivia('SELECT 1 ; -- a\n# b')).toEqual({ core: 'SELECT 1', trivia: '; -- a\n# b' });
    expect(splitTrailingTrivia('SELECT 1')).toEqual({ core: 'SELECT 1', trivia: '' });
  });
});
