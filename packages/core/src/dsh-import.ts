/**
 * 从 DSH 桌面版的本地文件导入主机与数据源。
 * 这两个文件是没有文档的内部格式，只做单向导入；解析时只认我们用得到的字段。
 */
import type { DbConnectionInput, DbEngine, SshAuthKind, SshHostInput } from '@hub/shared';
import { join } from 'node:path';

export interface DshPaths {
  ssh: string | null;
  datasource: string | null;
}

export interface DshSkipped {
  name: string;
  reason: string;
}

export interface DshSshImport {
  hosts: SshHostInput[];
  /** 导入成功但没有带凭证、需要在平台上补填的主机别名。 */
  needsSecret: string[];
  skipped: DshSkipped[];
}

export interface DshDatasourceImport {
  connections: DbConnectionInput[];
  /** 导入成功、但文件里没有存密码的连接名：平台按空密码连接，连不上再补填。 */
  missingPassword: string[];
  skipped: DshSkipped[];
}

/** DSH 桌面版的运行目录；Windows 下在 %APPDATA%\dsh-desktop\harness。 */
export function defaultDshPaths(home: string, env: NodeJS.ProcessEnv = process.env): DshPaths {
  const base =
    env.APPDATA
      ? join(env.APPDATA, 'dsh-desktop', 'harness')
      : process.platform === 'win32'
        ? join(home, 'AppData', 'Roaming', 'dsh-desktop', 'harness')
        : join(home, '.config', 'dsh-desktop', 'harness');
  return { ssh: join(base, 'dsh-ssh.json'), datasource: join(base, 'dsh-datasource', 'connections.json') };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(str).filter((s) => s.length > 0) : [];
}

export function parseDshSshFile(text: string): DshSshImport {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error('DSH 的 SSH 文件不是合法的 JSON');
  }
  const record = asRecord(root);
  if (!record || !Array.isArray(record.hosts)) throw new Error('DSH 的 SSH 文件里没有 hosts 数组');

  const result: DshSshImport = { hosts: [], needsSecret: [], skipped: [] };
  for (const raw of record.hosts) {
    const item = asRecord(raw);
    if (!item) continue;
    const alias = str(item.alias);
    if (!alias || !str(item.host)) {
      result.skipped.push({ name: alias || '(无别名)', reason: '缺少别名或地址' });
      continue;
    }
    const auth = asRecord(item.auth);
    const kind = str(auth?.kind).toLowerCase();
    const password = str(auth?.password);
    let authKind: SshAuthKind = 'password';
    let secret: Pick<SshHostInput, 'password' | 'privateKey' | 'passphrase'> = {};
    if (kind === 'password' && password) {
      secret = { password };
    } else if (kind === 'password') {
      result.needsSecret.push(alias);
    } else if (kind === 'key' || kind === 'privatekey' || kind === 'private-key') {
      // 密钥条目的存放格式未公开，只导入主机信息，密钥需要重新填写。
      authKind = 'key';
      result.needsSecret.push(alias);
    } else {
      result.skipped.push({ name: alias, reason: `不支持的认证方式：${kind || '(空)'}` });
      continue;
    }
    const port = typeof item.port === 'number' && item.port > 0 ? item.port : 22;
    result.hosts.push({
      alias,
      host: str(item.host),
      port,
      user: str(item.user),
      authKind,
      ...secret,
      tags: strList(item.tags),
      description: str(item.description) || undefined,
      proxyJump: strList(item.proxyJump),
    });
  }
  return result;
}

const ENGINE_BY_KIND: Record<string, DbEngine> = {
  mysql: 'mysql',
  mariadb: 'mysql',
  doris: 'doris',
  postgres: 'postgres',
  postgresql: 'postgres',
};

export function parseDshDatasourceFile(text: string): DshDatasourceImport {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new Error('DSH 的数据源文件不是合法的 JSON');
  }
  const record = asRecord(root);
  if (!record || !Array.isArray(record.connections)) {
    throw new Error('DSH 的数据源文件里没有 connections 数组');
  }

  const result: DshDatasourceImport = { connections: [], missingPassword: [], skipped: [] };
  for (const raw of record.connections) {
    const item = asRecord(raw);
    if (!item) continue;
    const name = str(item.name);
    const kind = str(item.kind).toLowerCase();
    const engine = ENGINE_BY_KIND[kind];
    if (!name || !engine) {
      result.skipped.push({ name: name || '(无名)', reason: `暂不支持的引擎：${kind || '(空)'}` });
      continue;
    }
    if (!str(item.host)) {
      result.skipped.push({ name, reason: '缺少地址（本地文件型数据库暂不支持）' });
      continue;
    }
    const password = str(item.password);
    const connection: DbConnectionInput = {
      name,
      engine,
      host: str(item.host),
      port: typeof item.port === 'number' && item.port > 0 ? item.port : engine === 'postgres' ? 5432 : 3306,
      database: str(item.database) || 'postgres',
      user: str(item.user),
      ssl: item.ssl === true,
      readOnly: item.readOnly !== false,
      notes: str(item.notes) || undefined,
    };
    if (password) connection.password = password;
    else result.missingPassword.push(name);
    result.connections.push(connection);
  }
  return result;
}
