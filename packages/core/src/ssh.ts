/**
 * SSH 连接、执行命令、传输文件。
 * 凭证只在本模块内部使用，不会出现在任何返回值里。
 */
import { createHash } from 'node:crypto';
import { Client, type ConnectConfig } from 'ssh2';
import type { TestResult } from '@hub/shared';

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  authKind: 'password' | 'key';
  password?: string;
  privateKey?: string;
  passphrase?: string;
  timeoutMs?: number;
}

/** 主机指纹策略：返回 true 表示接受这台主机。fingerprint 形如 "SHA256:xxxx"。 */
export interface HostKeyPolicy {
  verify(host: string, port: number, fingerprint: string): Promise<boolean>;
}

export class SshHostKeyRejected extends Error {
  readonly fingerprint: string;

  constructor(fingerprint: string) {
    super(`主机指纹与已记录的不一致（${fingerprint}），已拒绝连接。请先核实该主机是否重装或换钥。`);
    this.name = 'SshHostKeyRejected';
    this.fingerprint = fingerprint;
  }
}

/** OpenSSH 标准格式的主机公钥指纹：SHA256: 后接无填充的 base64。 */
export function hostKeyFingerprint(publicKeyBlob: Uint8Array): string {
  return `SHA256:${createHash('sha256').update(publicKeyBlob).digest('base64').replace(/=+$/, '')}`;
}

export interface SshExecOptions {
  timeoutMs?: number;
  /** stdout 与 stderr 各自的上限。 */
  maxOutputBytes?: number;
}

export interface SshExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** 输出超过上限时保留首尾，中间用一行提示代替。 */
export class CappedBuffer {
  private head: Buffer[] = [];
  private tail: Buffer[] = [];
  private headBytes = 0;
  private tailBytes = 0;
  private readonly max: number;
  total = 0;

  constructor(max: number) {
    this.max = max;
  }

  push(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.total <= this.max) {
      this.head.push(chunk);
      this.headBytes += chunk.length;
      return;
    }
    const half = Math.floor(this.max / 2);
    // 第一次超出：先把开头补满或截到一半，剩下的进尾部
    let rest = chunk;
    if (this.headBytes < half) {
      const joined = Buffer.concat(this.head);
      const take = Math.min(half - joined.length, rest.length);
      this.head = [Buffer.concat([joined, rest.subarray(0, take)])];
      this.headBytes = this.head[0]!.length;
      rest = rest.subarray(take);
    } else if (this.headBytes > half) {
      this.head = [Buffer.concat(this.head).subarray(0, half)];
      this.headBytes = half;
    }
    if (rest.length === 0) return;
    this.tail.push(rest);
    this.tailBytes += rest.length;
    while (this.tail.length > 1 && this.tailBytes - this.tail[0]!.length >= half) {
      this.tailBytes -= this.tail[0]!.length;
      this.tail.shift();
    }
  }

  text(): { text: string; truncated: boolean; omitted: number } {
    if (this.total <= this.max) return { text: Buffer.concat(this.head).toString('utf8'), truncated: false, omitted: 0 };
    const half = Math.floor(this.max / 2);
    const head = Buffer.concat(this.head).subarray(0, half).toString('utf8');
    const tailAll = Buffer.concat(this.tail);
    const tail = tailAll.subarray(Math.max(0, tailAll.length - half)).toString('utf8');
    const omitted = this.total - half - Math.min(half, tailAll.length);
    return { text: `${head}\n…[已省略 ${omitted} 字节]…\n${tail}`, truncated: true, omitted };
  }
}

export function connectSsh(target: SshTarget, policy?: HostKeyPolicy): Promise<Client> {
  const client = new Client();
  const timeoutMs = target.timeoutMs ?? 15_000;
  const label = `${target.host}:${target.port}`;

  return new Promise<Client>((resolve, reject) => {
    let settled = false;
    let rejectedFingerprint: string | null = null;
    const timer = setTimeout(() => {
      fail(new Error(`连接 ${label} 超时（${timeoutMs}ms）`));
    }, timeoutMs);

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        client.end();
      } catch {
        // 连接可能尚未建立
      }
      reject(err);
    }

    client.on('ready', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(client);
    });
    client.on('error', (err: Error) => {
      if (rejectedFingerprint) fail(new SshHostKeyRejected(rejectedFingerprint));
      else fail(err instanceof Error ? err : new Error(String(err)));
    });
    client.on('close', () => {
      if (!settled) fail(new Error(`连接 ${label} 在就绪前被关闭`));
    });

    const config: ConnectConfig = {
      host: target.host,
      port: target.port,
      username: target.user,
      readyTimeout: timeoutMs,
      keepaliveInterval: 10_000,
      // 不让库替我们散列：这里用原始公钥算出 OpenSSH 标准格式的指纹，方便和 ssh-keygen -lf 对照
      hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
        const fingerprint = hostKeyFingerprint(key);
        const decide = (ok: boolean) => {
          if (!ok) rejectedFingerprint = fingerprint;
          verify(ok);
        };
        try {
          const verdict = policy ? policy.verify(target.host, target.port, fingerprint) : true;
          Promise.resolve(verdict).then(decide).catch(() => decide(false));
        } catch {
          decide(false);
        }
      },
    };
    if (target.authKind === 'key') {
      config.privateKey = target.privateKey ?? '';
      if (target.passphrase) config.passphrase = target.passphrase;
    } else {
      config.password = target.password ?? '';
    }
    try {
      client.connect(config);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export async function sshTest(target: SshTarget, policy?: HostKeyPolicy): Promise<TestResult> {
  const started = Date.now();
  let client: Client | null = null;
  try {
    client = await connectSsh(target, policy);
    // 探测命令在 POSIX shell、cmd、PowerShell 里都能跑
    const probe = await sshExec(client, 'echo hub-ok', { timeoutMs: target.timeoutMs ?? 15_000, maxOutputBytes: 1024 });
    // 个别服务端不发退出状态，只要标记在就按成功算
    const ok = probe.stdout.includes('hub-ok') && (probe.code === 0 || probe.code === null);
    let detail = '';
    if (ok) {
      // 系统信息只是锦上添花，失败不影响测试结论
      try {
        const info = await sshExec(client, 'uname -srm', { timeoutMs: 5000, maxOutputBytes: 1024 });
        detail = info.stdout.replace(/\s+/g, ' ').trim().slice(0, 120);
      } catch {
        detail = '';
      }
    }
    return {
      ok,
      at: started,
      durationMs: Date.now() - started,
      message: ok ? `连接成功${detail ? `：${detail}` : ''}` : `已连上，但探测命令返回 ${probe.code}`,
      detail: probe.stderr.trim().slice(0, 300) || undefined,
    };
  } catch (err) {
    return {
      ok: false,
      at: started,
      durationMs: Date.now() - started,
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    client?.end();
  }
}

export function sshExec(client: Client, command: string, opts: SshExecOptions = {}): Promise<SshExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const max = opts.maxOutputBytes ?? 20_000;
  return new Promise<SshExecResult>((resolve, reject) => {
    client.exec(command, { pty: false }, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      const started = Date.now();
      const stdout = new CappedBuffer(max);
      const stderr = new CappedBuffer(max);
      let code: number | null = null;
      let signal: string | null = null;
      let timedOut = false;
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        const out = stdout.text();
        const errOut = stderr.text();
        resolve({
          code,
          signal,
          stdout: out.text,
          stderr: errOut.text,
          stdoutTruncated: out.truncated,
          stderrTruncated: errOut.truncated,
          timedOut,
          durationMs: Date.now() - started,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          stream.close();
        } catch {
          // 通道可能已经关闭
        }
        finish();
      }, timeoutMs);

      stream.on('data', (chunk: Buffer) => stdout.push(chunk));
      stream.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
      stream.on('exit', (exitCode: number | null, exitSignal: string | null) => {
        code = exitCode;
        signal = exitSignal;
      });
      stream.on('error', (e: Error) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          reject(e);
        }
      });
      stream.on('close', finish);
    });
  });
}

export function sshTransfer(
  client: Client,
  direction: 'upload' | 'download',
  localPath: string,
  remotePath: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    client.sftp((err, sftp) => {
      if (err) {
        reject(err);
        return;
      }
      const done = (e: Error | undefined | null) => {
        try {
          sftp.end();
        } catch {
          // 已经关闭
        }
        if (e) reject(e);
        else resolve();
      };
      if (direction === 'upload') sftp.fastPut(localPath, remotePath, done);
      else sftp.fastGet(remotePath, localPath, done);
    });
  });
}
