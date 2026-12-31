/** 在同步包里按别名 / 名称 / id 找主机和连接，并换算成建连需要的参数。 */
import type { DbTarget, QueryOptions, SshTarget } from '@hub/core';
import type { SyncBundle } from '@hub/shared';

export type HostView = SyncBundle['sshHosts'][number];
export type ConnectionView = SyncBundle['dbConnections'][number];

function pick<T extends { id: string }>(items: T[], labelKey: keyof T, query: string): T | undefined {
  const wanted = query.trim();
  const lower = wanted.toLowerCase();
  const byLabel = items.find((item) => String(item[labelKey]).toLowerCase() === lower);
  if (byLabel) return byLabel;
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;
  // 只有一个包含关键词的候选时也接受，方便模型少打几个字
  const partial = items.filter((item) => String(item[labelKey]).toLowerCase().includes(lower));
  return partial.length === 1 ? partial[0] : undefined;
}

export function findHost(bundle: SyncBundle, query: string): HostView | undefined {
  return pick(bundle.sshHosts, 'alias', query);
}

export function findConnection(bundle: SyncBundle, query: string): ConnectionView | undefined {
  return pick(bundle.dbConnections, 'name', query);
}

export function hostNames(bundle: SyncBundle): string[] {
  return bundle.sshHosts.map((h) => h.alias);
}

export function connectionNames(bundle: SyncBundle): string[] {
  return bundle.dbConnections.map((c) => c.name);
}

export function sshTargetOf(host: HostView): SshTarget {
  return {
    host: host.host,
    port: host.port,
    user: host.user,
    authKind: host.authKind,
    password: host.password,
    privateKey: host.privateKey,
    passphrase: host.passphrase,
    timeoutMs: host.timeoutMs ?? 15_000,
  };
}

export function dbTargetOf(conn: ConnectionView): DbTarget {
  return {
    engine: conn.engine,
    host: conn.host,
    port: conn.port,
    database: conn.database,
    user: conn.user,
    // 平台上没保存密码时同步包里没有这个字段：按空密码连接（有的库本来就不设密码）
    password: conn.password ?? '',
    ssl: conn.ssl,
  };
}

export function queryOptionsOf(conn: ConnectionView): QueryOptions {
  return {
    rowLimit: conn.rowLimit ?? 500,
    readOnly: conn.readOnly ?? true,
    queryTimeoutSec: conn.queryTimeoutSec ?? 30,
    redactColumns: conn.redactColumns ?? [],
  };
}
