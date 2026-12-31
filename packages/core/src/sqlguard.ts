/**
 * SQL 防护：只读语句判定、单语句限制、行数上限。
 * 这是能力的属性（"这个连接是只读的"），不是授权流程；调用是否放行由宿主 agent 平台决定。
 *
 * 分词规则刻意保守：不把反斜杠当转义、字符串必须闭合，宁可拒绝一条写法少见的查询，
 * 也不给"把第二条语句藏进字符串"留口子。真正的单语句保证来自驱动层
 * （MySQL 关闭 multipleStatements，PostgreSQL 走扩展协议），这里是第二层。
 */
import type { DbEngine } from '@hub/shared';

export type StatementKind = 'select' | 'with' | 'show' | 'describe' | 'explain' | 'write' | 'other';

export interface SqlToken {
  value: string;
  /** true 表示未加引号的单词（关键字或标识符）。 */
  word: boolean;
  /** 所在括号深度；0 表示最外层。 */
  depth: number;
}

export interface SqlComment {
  start: number;
  end: number;
}

export interface SqlVerdict {
  ok: boolean;
  kind: StatementKind;
  reason?: string;
}

export interface TokenizeResult {
  tokens: SqlToken[];
  comments: SqlComment[];
  /** 字符串或引用标识符没有闭合。 */
  unterminated: boolean;
}

export function tokenizeSql(sql: string, engine: DbEngine = 'mysql'): TokenizeResult {
  const tokens: SqlToken[] = [];
  const comments: SqlComment[] = [];
  const push = (value: string, word: boolean, depth: number) => tokens.push({ value, word, depth });
  let i = 0;
  let depth = 0;
  let unterminated = false;
  const n = sql.length;
  // # 注释是 MySQL 系的语法；PostgreSQL 里 # 是运算符，不能当注释。
  const hashComments = engine !== 'postgres';

  const lineComment = (start: number) => {
    let j = start;
    while (j < n && sql[j] !== '\n') j++;
    comments.push({ start, end: j });
    return j;
  };

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1]! : '';

    if (ch === '-' && next === '-' && (engine === 'postgres' || i + 2 >= n || /[\s\x00-\x1f]/.test(sql[i + 2]!))) {
      // MySQL 系规定 -- 后面必须跟空白才算注释；PostgreSQL 没有这个要求
      i = lineComment(i);
      continue;
    }
    if (ch === '#' && hashComments) {
      i = lineComment(i);
      continue;
    }
    if (ch === '/' && next === '*') {
      const close = sql.indexOf('*/', i + 2);
      if (close < 0) {
        comments.push({ start: i, end: n });
        unterminated = true;
        break;
      }
      comments.push({ start: i, end: close + 2 });
      i = close + 2;
      continue;
    }
    if (ch === '$' && /[$A-Za-z_]/.test(next)) {
      // PostgreSQL 的 $tag$...$tag$ 字符串
      let j = i + 1;
      while (j < n && sql[j] !== '$') j++;
      const tag = sql.slice(i, j + 1);
      const close = sql.indexOf(tag, j + 1);
      if (close < 0) {
        unterminated = true;
        break;
      }
      push(sql.slice(j + 1, close), false, depth);
      i = close + tag.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (sql[j] === ch) {
          // 连续两个引号表示字符串里的一个引号
          if (ch !== '`' && sql[j + 1] === ch) {
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) {
        unterminated = true;
        break;
      }
      push(sql.slice(i + 1, j), false, depth);
      i = j + 1;
      continue;
    }
    if (ch === '(') {
      depth++;
      push('(', false, depth);
      i++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (ch === '@') {
      // 会话变量 @x / @@global.x，整体作为一个词元
      let j = i;
      while (j < n && /[@\w$.]/.test(sql[j]!)) j++;
      push(sql.slice(i, j), false, depth);
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[\w$]/.test(sql[j]!)) j++;
      push(sql.slice(i, j), true, depth);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[\w.]/.test(sql[j]!)) j++;
      push(sql.slice(i, j), false, depth);
      i = j;
      continue;
    }
    if (ch === ';') push(';', false, depth);
    i++;
  }
  return { tokens, comments, unterminated };
}

const READ_STARTERS: Record<string, StatementKind> = {
  SELECT: 'select',
  WITH: 'with',
  VALUES: 'select',
  TABLE: 'select',
  SHOW: 'show',
  DESC: 'describe',
  DESCRIBE: 'describe',
  EXPLAIN: 'explain',
};

/** 连接可写时也只放行这些语句类型；存储过程、授权、事务控制等一律不给模型。 */
const WRITE_STARTERS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'COMMENT',
]);

/** 只读模式下不允许出现的写操作关键字。 */
const WRITE_WORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'TRUNCATE', 'CREATE', 'DROP', 'ALTER', 'GRANT', 'REVOKE',
  'CALL', 'DO', 'SET', 'RESET', 'COPY', 'VACUUM', 'ANALYZE', 'COMMENT', 'LOAD', 'INSTALL', 'ATTACH', 'DETACH',
  'IMPORT', 'EXPORT', 'USE', 'KILL', 'OPTIMIZE', 'REFRESH', 'BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'LOCK',
  'UNLOCK', 'HANDLER', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'SIGNAL', 'CANCEL', 'PAUSE', 'RESUME', 'STOP',
  'RESTART', 'ADMIN', 'SWITCH',
]);

/** 只读模式下不允许调用的函数：sleep 类会占住连接，文件、锁与程序类会碰到底层系统。 */
const WRITE_FUNCTIONS = new Set([
  'SLEEP', 'BENCHMARK', 'PG_SLEEP', 'PG_READ_FILE', 'PG_READ_BINARY_FILE', 'PG_LS_DIR', 'PG_STAT_FILE',
  'LOAD_FILE', 'LO_IMPORT', 'LO_EXPORT', 'NEXTVAL', 'SETVAL', 'DBLINK_EXEC', 'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND', 'PG_RELOAD_CONF', 'PG_ROTATE_LOGFILE', 'GET_LOCK', 'RELEASE_LOCK', 'IS_FREE_LOCK',
  'IS_USED_LOCK', 'RELEASE_ALL_LOCKS',
]);

/** EXPLAIN 后面允许跟的修饰词。 */
const EXPLAIN_MODIFIERS = new Set(['ANALYZE', 'VERBOSE', 'PLAN', 'SHAPE', 'PIPELINE', 'PARALLEL', 'FORMAT', 'COSTS']);

/** 两个词连在一起才构成危险的组合。 */
function forbiddenPair(a: string, b: string): string | null {
  if (a === 'FOR' && (b === 'UPDATE' || b === 'SHARE' || b === 'NO' || b === 'KEY')) return `${a} ${b}`;
  if (a === 'INTO' && (b === 'OUTFILE' || b === 'DUMPFILE' || b.startsWith('@'))) return `${a} ${b}`;
  if (a === 'LOCK' && b === 'IN') return `${a} ${b}`;
  return null;
}

/** 判定一条 SQL 在当前模式下是否允许执行。 */
export function inspectSql(engine: DbEngine, sql: string, readOnly: boolean): SqlVerdict {
  const { tokens, unterminated } = tokenizeSql(sql, engine);
  if (unterminated) return { ok: false, kind: 'other', reason: '字符串、注释或 $ 引用没有闭合' };

  const significant = tokens.filter((t) => t.word || t.value === ';');
  if (significant.length === 0) return { ok: false, kind: 'other', reason: 'SQL 为空' };

  const last = significant[significant.length - 1]!;
  const semicolons = significant.filter((t) => t.value === ';');
  if (semicolons.length > 1 || (semicolons.length === 1 && last !== semicolons[0])) {
    return { ok: false, kind: 'other', reason: '一次只能执行一条语句' };
  }

  const first = significant[0]!;
  if (!first.word) return { ok: false, kind: 'other', reason: '无法识别的语句' };
  const head = first.value.toUpperCase();
  const kind: StatementKind = READ_STARTERS[head] ?? (WRITE_STARTERS.has(head) ? 'write' : 'other');

  if (!(head in READ_STARTERS)) {
    if (!WRITE_STARTERS.has(head)) return { ok: false, kind, reason: `不支持的语句类型：${first.value}` };
    if (readOnly) return { ok: false, kind, reason: `该连接为只读，不允许执行 ${first.value}` };
    return { ok: true, kind };
  }

  // 先查词组，拒绝理由更具体（"FOR UPDATE" 而不是单独的 "UPDATE"）
  for (let i = 1; i + 1 < tokens.length; i++) {
    if (!tokens[i]!.word || !tokens[i + 1]!.word) continue;
    const pair = forbiddenPair(tokens[i]!.value.toUpperCase(), tokens[i + 1]!.value.toUpperCase());
    if (pair) return { ok: false, kind, reason: `该连接为只读，语句中出现了 ${pair}` };
  }
  for (let i = 1; i + 1 < tokens.length; i++) {
    if (tokens[i]!.word && tokens[i]!.value.toUpperCase() === 'INTO' && tokens[i + 1]!.value.startsWith('@')) {
      return { ok: false, kind, reason: '该连接为只读，语句中出现了 INTO @变量' };
    }
  }

  const words = tokens.filter((t) => t.word);
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!.value.toUpperCase();
    // EXPLAIN ANALYZE / EXPLAIN VERBOSE、SHOW CREATE TABLE 里的第二个词是只读的
    if (i === 1 && ((head === 'EXPLAIN' && EXPLAIN_MODIFIERS.has(w)) || (head === 'SHOW' && w === 'CREATE'))) continue;
    if (WRITE_WORDS.has(w)) return { ok: false, kind, reason: `该连接为只读，语句中出现了 ${w}` };

    // 函数调用：这个单词在完整词元序列里紧跟一个 "("
    const tokenIndex = tokens.indexOf(words[i]!);
    if (tokens[tokenIndex + 1]?.value === '(' && WRITE_FUNCTIONS.has(w)) {
      return { ok: false, kind, reason: `只读模式下不允许调用 ${w}` };
    }
  }
  return { ok: true, kind };
}

export function hasTopLevelLimit(sql: string, engine: DbEngine = 'mysql'): boolean {
  const { tokens } = tokenizeSql(sql, engine);
  return tokens.some((t) => t.word && t.depth === 0 && t.value.toUpperCase() === 'LIMIT');
}

/** 去掉末尾的分号与尾随注释，返回正文和被摘掉的部分。 */
export function splitTrailingTrivia(sql: string, engine: DbEngine = 'mysql'): { core: string; trivia: string } {
  let text = sql.trimEnd();
  let trivia = '';
  for (let round = 0; round < 4; round++) {
    let changed = false;
    const { comments, unterminated } = tokenizeSql(text, engine);
    if (!unterminated && comments.length > 0) {
      const lastComment = comments[comments.length - 1]!;
      if (lastComment.end >= text.length) {
        // 最后一个注释一直到文本末尾；前面只隔着空白的注释也一起摘掉
        let start = lastComment.start;
        for (let k = comments.length - 2; k >= 0; k--) {
          if (/^\s*$/.test(text.slice(comments[k]!.end, start))) start = comments[k]!.start;
          else break;
        }
        trivia = text.slice(start) + trivia;
        text = text.slice(0, start).trimEnd();
        changed = true;
      }
    }
    if (text.endsWith(';')) {
      trivia = `;${trivia ? ' ' : ''}${trivia}`;
      text = text.slice(0, -1).trimEnd();
      changed = true;
    }
    if (!changed) break;
  }
  return { core: text, trivia };
}

/** 查询语句最外层没有 LIMIT 时补上一个，避免大表结果撑爆上下文。 */
export function applyRowLimit(sql: string, kind: StatementKind, limit: number, engine: DbEngine = 'mysql'): string {
  if (kind !== 'select' && kind !== 'with') return sql;
  if (hasTopLevelLimit(sql, engine)) return sql;
  const { core, trivia } = splitTrailingTrivia(sql, engine);
  const tail = trivia.replace(/^\s*;+\s*/, '').replace(/\s*;+\s*$/, '').trim();
  return tail ? `${core}\nLIMIT ${limit}\n${tail}` : `${core}\nLIMIT ${limit}`;
}
