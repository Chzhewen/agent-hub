import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { randomKeyBytes, toBase64Url } from '../src/crypto.ts';
import {
  SYNC_MAGIC,
  SyncAuthError,
  fetchBundle,
  fetchManifest,
  openPayload,
  sealPayload,
  sendAck,
  syncKeyHash,
  syncPaths,
} from '../src/sync.ts';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function startPlatform(handler: (req: IncomingMessage, body: Buffer) => Promise<{ status: number; body: Uint8Array | string }>) {
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const out = await handler(req, body);
    res.writeHead(out.status, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.from(out.body));
  });
  return new Promise<{ url: string }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  }).finally(() => {
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  });
}

describe('sync protocol', () => {
  it('信封以 HUBS 开头，密文里看不到明文', () => {
    const key = toBase64Url(randomKeyBytes());
    const sealed = sealPayload('bundle', 'dev-1', key, { password: 'top-secret-value' });
    expect(Buffer.from(sealed.subarray(0, 4)).toString('ascii')).toBe('HUBS');
    expect(Buffer.from(sealed).includes('top-secret-value')).toBe(false);
    expect(openPayload('bundle', 'dev-1', key, sealed)).toEqual({ password: 'top-secret-value' });
  });

  it('换设备、换用途、换凭证都解不开', () => {
    const key = toBase64Url(randomKeyBytes());
    const other = toBase64Url(randomKeyBytes());
    const sealed = sealPayload('manifest', 'dev-1', key, { v: 1 });
    expect(() => openPayload('manifest', 'dev-2', key, sealed)).toThrow();
    expect(() => openPayload('bundle', 'dev-1', key, sealed)).toThrow();
    expect(() => openPayload('manifest', 'dev-1', other, sealed)).toThrow();
    sealed[sealed.length - 1]! ^= 0xff;
    expect(() => openPayload('manifest', 'dev-1', key, sealed)).toThrow();
  });

  it('凭证散列不含凭证本身，路径按设备隔离', () => {
    const key = toBase64Url(randomKeyBytes());
    expect(syncKeyHash(key)).not.toContain(key);
    expect(syncKeyHash(key)).toHaveLength(64);
    expect(syncPaths('dev-1').manifest).toBe('/api/sync/dev-1/manifest');
    expect(() => syncPaths('../evil')).toThrow();
    expect(SYNC_MAGIC).toHaveLength(4);
  });

  it('客户端带上 Bearer 凭证，并解密清单与同步包，回执可送达', async () => {
    const key = toBase64Url(randomKeyBytes());
    const seen: Array<{ url: string; auth: string | undefined; body: string }> = [];
    const manifest = { v: 7, serverTime: 1, counts: { sshHosts: 1, dbConnections: 2, skills: 0, knowledge: 0 } };
    const bundle = { v: 7, serverTime: 1, sshHosts: [{ alias: 'h' }], dbConnections: [], skills: [], knowledge: [], annotations: {} };
    const { url } = await startPlatform(async (req, body) => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization, body: body.toString('utf8') });
      if (req.url === '/api/sync/dev-1/manifest') return { status: 200, body: sealPayload('manifest', 'dev-1', key, manifest) };
      if (req.url === '/api/sync/dev-1/bundle') return { status: 200, body: sealPayload('bundle', 'dev-1', key, bundle) };
      if (req.url === '/api/sync/dev-1/ack' && req.method === 'POST') return { status: 200, body: sealPayload('manifest', 'dev-1', key, { ok: true }) };
      return { status: 404, body: 'nope' };
    });

    expect(await fetchManifest(url, 'dev-1', key)).toEqual(manifest);
    expect(await fetchBundle(url, 'dev-1', key)).toEqual(bundle);
    await sendAck(url, 'dev-1', key, { v: 7, status: 'ok' });

    expect(seen.map((s) => s.url)).toEqual([
      '/api/sync/dev-1/manifest',
      '/api/sync/dev-1/bundle',
      '/api/sync/dev-1/ack',
    ]);
    for (const s of seen) expect(s.auth).toBe(`Bearer ${key}`);
    expect(JSON.parse(seen[2]!.body)).toEqual({ v: 7, status: 'ok' });
  });

  it('平台返回 401 时抛出可识别的凭证错误', async () => {
    const { url } = await startPlatform(async () => ({ status: 401, body: '{"error":"revoked"}' }));
    const key = toBase64Url(randomKeyBytes());
    await expect(fetchManifest(url, 'dev-1', key)).rejects.toMatchObject({ name: 'SyncAuthError', status: 401 });
    await expect(fetchManifest(url, 'dev-1', key)).rejects.toBeInstanceOf(SyncAuthError);
  });

  it('平台返回明文时不会误当成数据', async () => {
    const { url } = await startPlatform(async () => ({ status: 200, body: '<html>login</html>' }));
    const key = toBase64Url(randomKeyBytes());
    await expect(fetchBundle(url, 'dev-1', key)).rejects.toThrow(/HUBS/);
  });

  it('连不上平台时给出可读的错误', async () => {
    const key = toBase64Url(randomKeyBytes());
    await expect(fetchManifest('http://127.0.0.1:1', 'dev-1', key, { timeoutMs: 2000 })).rejects.toThrow(/无法连接到平台/);
  });
});
