/**
 * 同步协议：清单、同步包、回执。
 * 请求用 Bearer 凭证；响应体一律是加密信封（magic | nonce | ciphertext | tag），
 * 所以即使 HTTPS 在中间设备上终结，明文也不会出现在代理日志或缓存里。
 */
import type { SyncAck, SyncBundle, SyncManifest } from '@hub/shared';
import { deriveKey, fromBase64Url, open, seal, sha256Hex, utf8 } from './crypto.ts';

export const SYNC_MAGIC = utf8('HUBS');
export const SYNC_PROTOCOL_VERSION = 1;

/** 同步凭证错误（无效、被撤销、设备不存在）。 */
export class SyncAuthError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'SyncAuthError';
    this.status = status;
  }
}

export function syncPaths(deviceId: string): { manifest: string; bundle: string; ack: string } {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(deviceId)) throw new Error('设备 id 不合法');
  const base = `/api/sync/${deviceId}`;
  return { manifest: `${base}/manifest`, bundle: `${base}/bundle`, ack: `${base}/ack` };
}

export function syncKeyToBytes(syncKey: string): Uint8Array {
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(syncKey);
  } catch {
    throw new Error('同步凭证格式不正确');
  }
  if (bytes.length !== 32) throw new Error('同步凭证长度不正确');
  return bytes;
}

/** 服务端只保存这个散列，数据库泄露也不会泄露凭证。 */
export function syncKeyHash(syncKey: string): string {
  return sha256Hex(`agent-hub-sync:${syncKey}`);
}

/** 每台设备派生出不同的信封密钥。 */
function envelopeKey(syncKey: string, deviceId: string): Uint8Array {
  return deriveKey(syncKeyToBytes(syncKey), `agent-hub/sync/${deviceId}`, `envelope/v${SYNC_PROTOCOL_VERSION}`);
}

type PayloadKind = 'manifest' | 'bundle' | 'target';

function aadFor(kind: PayloadKind, deviceId: string): Uint8Array {
  return utf8(`${SYNC_PROTOCOL_VERSION}:${kind}:${deviceId}`);
}

export function sealPayload(kind: PayloadKind, deviceId: string, syncKey: string, payload: unknown): Uint8Array {
  const plain = utf8(JSON.stringify(payload));
  const sealed = seal(plain, envelopeKey(syncKey, deviceId), aadFor(kind, deviceId));
  const out = new Uint8Array(SYNC_MAGIC.length + sealed.length);
  out.set(SYNC_MAGIC, 0);
  out.set(sealed, SYNC_MAGIC.length);
  return out;
}

export function openPayload<T>(kind: PayloadKind, deviceId: string, syncKey: string, data: Uint8Array): T {
  if (data.length <= SYNC_MAGIC.length) throw new Error('同步响应为空或不完整');
  for (let i = 0; i < SYNC_MAGIC.length; i++) {
    if (data[i] !== SYNC_MAGIC[i]) throw new Error('同步响应格式不正确（缺少 HUBS 头）');
  }
  const body = data.subarray(SYNC_MAGIC.length);
  const plain = open(body, envelopeKey(syncKey, deviceId), aadFor(kind, deviceId));
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}

// ---------- 客户端（插件侧） ----------

export interface SyncClientOptions {
  timeoutMs?: number;
}

function joinUrl(endpoint: string, path: string): string {
  return `${endpoint.replace(/\/+$/, '')}${path}`;
}

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))) {
    throw new Error('远程同步需要 HTTPS');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, redirect: 'error', signal: controller.signal });
  } catch (err) {
    const reason = err instanceof Error && err.name === 'AbortError' ? `请求超时（${timeoutMs}ms）` : String(err);
    throw new Error(`无法连接到平台 ${url}：${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

async function call(
  endpoint: string,
  path: string,
  syncKey: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Uint8Array> {
  const res = await request(joinUrl(endpoint, path), {
    ...init,
    headers: { Authorization: `Bearer ${syncKey}`, 'Content-Type': 'application/json', ...init.headers },
  }, timeoutMs);
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new SyncAuthError(`平台返回 ${res.status}：${text || res.statusText}`, res.status);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export async function fetchManifest(
  endpoint: string,
  deviceId: string,
  syncKey: string,
  opts: SyncClientOptions = {},
): Promise<SyncManifest> {
  const data = await call(endpoint, syncPaths(deviceId).manifest, syncKey, { method: 'GET' }, opts.timeoutMs ?? 10_000);
  return openPayload<SyncManifest>('manifest', deviceId, syncKey, data);
}

/** 取回加密信封本身（不解密），插件把它原样缓存到磁盘。 */
export async function fetchBundleSealed(
  endpoint: string,
  deviceId: string,
  syncKey: string,
  opts: SyncClientOptions = {},
): Promise<Uint8Array> {
  return call(endpoint, syncPaths(deviceId).bundle, syncKey, { method: 'GET' }, opts.timeoutMs ?? 30_000);
}

export async function fetchBundle(
  endpoint: string,
  deviceId: string,
  syncKey: string,
  opts: SyncClientOptions = {},
): Promise<SyncBundle> {
  const data = await fetchBundleSealed(endpoint, deviceId, syncKey, opts);
  return openPayload<SyncBundle>('bundle', deviceId, syncKey, data);
}

export async function sendAck(
  endpoint: string,
  deviceId: string,
  syncKey: string,
  ack: SyncAck,
  opts: SyncClientOptions = {},
): Promise<void> {
  await call(
    endpoint,
    syncPaths(deviceId).ack,
    syncKey,
    { method: 'POST', body: JSON.stringify(ack) },
    opts.timeoutMs ?? 10_000,
  );
}

export async function activateDevice(endpoint: string, deviceId: string, code: string): Promise<string> {
  syncPaths(deviceId);
  const bytes = await call(endpoint, '/api/sync/' + deviceId + '/activate', code, { method: 'POST' }, 10_000);
  const { syncKey } = JSON.parse(new TextDecoder().decode(bytes));
  syncKeyToBytes(syncKey);
  return syncKey;
}

type Target<K extends 'ssh' | 'db'> = SyncBundle[K extends 'ssh' ? 'sshHosts' : 'dbConnections'][number];

export async function fetchTarget<K extends 'ssh' | 'db'>(
  config: { endpoint: string; deviceId: string; syncKey: string }, kind: K, id: string,
): Promise<Target<K>> {
  const { endpoint, deviceId, syncKey } = config;
  syncPaths(deviceId);
  const bytes = await call(endpoint, '/api/sync/' + deviceId + '/target', syncKey,
    { method: 'POST', body: JSON.stringify({ kind, id }) }, 10_000);
  const target = openPayload<Target<K>>('target', deviceId, syncKey, bytes);
  if (target.id !== id || (kind === 'ssh') !== ('alias' in target)) throw new Error('连接目标不匹配');
  return target;
}
