import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestSshServer, type TestSshServer } from './support/ssh-test-server.ts';
import { HostKeyStore } from '../src/hostkeys.ts';
import { CappedBuffer, SshHostKeyRejected, connectSsh, sshExec, sshTest, sshTransfer, type SshTarget } from '../src/ssh.ts';

let ssh: TestSshServer;

beforeAll(async () => {
  ssh = await startTestSshServer();
});

afterAll(async () => {
  await ssh.close();
});

function target(over: Partial<SshTarget> = {}): SshTarget {
  return { host: '127.0.0.1', port: ssh.port, user: ssh.user, authKind: 'password', password: ssh.password, timeoutMs: 5000, ...over };
}

async function tempPath(name: string): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'hub-ssh-')), name);
}

describe('SSH 连接', () => {
  it('密码正确时测试连接成功并带回系统信息', async () => {
    const result = await sshTest(target());
    expect(result.ok).toBe(true);
    expect(result.message).toContain('Linux 6.1.0');
    expect(result.durationMs).toBeGreaterThan(0);
  });

  it('密码错误时失败，错误信息里不出现密码', async () => {
    const result = await sshTest(target({ password: 'wrong-secret' }));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/auth|password|认证|密码/i);
    expect(result.message).not.toContain('wrong-secret');
    expect(JSON.stringify(result)).not.toContain('wrong-secret');
  });

  it('连不上或超时给出可读的错误', async () => {
    const result = await sshTest(target({ port: 1, timeoutMs: 1500 }));
    expect(result.ok).toBe(false);
    expect(result.durationMs).toBeLessThan(5000);
  });

  it('指纹首次记录、之后一致就放行', async () => {
    const store = new HostKeyStore(await tempPath('known.json'));
    const first = await store.check('127.0.0.1', ssh.port, ssh.fingerprint);
    const second = await store.check('127.0.0.1', ssh.port, ssh.fingerprint);
    expect(first).toMatchObject({ ok: true, known: false, changed: false });
    expect(second).toMatchObject({ ok: true, known: true, changed: false });
    expect(await store.known('127.0.0.1', ssh.port)).toBe(ssh.fingerprint);
    expect(ssh.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  });

  it('指纹与记录不一致时拒绝连接', async () => {
    const store = new HostKeyStore(await tempPath('known.json'));
    await store.pin('127.0.0.1', ssh.port, 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    const result = await sshTest(target(), store);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/指纹/);
    await expect(connectSsh(target(), store)).rejects.toBeInstanceOf(SshHostKeyRejected);
  });

  it('指纹记录落盘后重新加载仍然有效', async () => {
    const path = await tempPath('known.json');
    const store = new HostKeyStore(path);
    await store.pin('Example.COM', 2222, 'SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    const reloaded = new HostKeyStore(path);
    expect(await reloaded.known('example.com', 2222)).toBe('SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    expect(await reloaded.known('example.com', 22)).toBeNull();
  });

  it('别的进程改了文件后，已经在运行的实例跟着更新', async () => {
    const path = await tempPath('known.json');
    const running = new HostKeyStore(path);
    expect((await running.check('example.com', 22, ssh.fingerprint)).known).toBe(false);
    await running.save();
    // 模拟命令行里的 hostkeys forget：另一个实例删掉记录
    expect(await new HostKeyStore(path).forget('example.com', 22)).toBe(true);
    expect(await running.known('example.com', 22)).toBeNull();
    expect((await running.check('example.com', 22, ssh.fingerprint)).known).toBe(false);
  });
});

describe('SSH 执行', () => {
  it('返回退出码、stdout 与 stderr', async () => {
    const client = await connectSsh(target());
    const result = await sshExec(client, 'fail');
    client.end();
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('boom');
    expect(result.timedOut).toBe(false);
  });

  it('输出超限时保留首尾并标明省略量', async () => {
    const client = await connectSsh(target());
    const result = await sshExec(client, 'big', { maxOutputBytes: 1000 });
    client.end();
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout).toMatch(/^x{400,}/);
    expect(result.stdout).toMatch(/x{400,}$/);
    expect(result.stdout).toContain('已省略');
  });

  it('命令超时后按超时返回，不一直等', async () => {
    const client = await connectSsh(target());
    const result = await sshExec(client, 'sleep', { timeoutMs: 300 });
    client.end();
    expect(result.timedOut).toBe(true);
    expect(result.durationMs).toBeLessThan(1200);
  });

  it('上传后下载，内容一致', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hub-sftp-'));
    const local = join(dir, 'local.txt');
    const back = join(dir, 'back.txt');
    const content = '上传内容\n'.repeat(5000);
    await writeFile(local, content, 'utf8');
    const client = await connectSsh(target());
    await sshTransfer(client, 'upload', local, '/remote/notes.txt');
    await sshTransfer(client, 'download', back, '/remote/notes.txt');
    client.end();
    expect(ssh.files.get('/remote/notes.txt')?.toString('utf8')).toBe(content);
    expect(await readFile(back, 'utf8')).toBe(content);
  });
});

describe('CappedBuffer', () => {
  it('不超限时原样返回', () => {
    const buf = new CappedBuffer(10);
    buf.push(Buffer.from('abc'));
    buf.push(Buffer.from('def'));
    expect(buf.text()).toEqual({ text: 'abcdef', truncated: false, omitted: 0 });
  });

  it('超限时保留前一半和后一半', () => {
    const buf = new CappedBuffer(10);
    for (const ch of 'abcdefghijklmnopqrstuvwxyz') buf.push(Buffer.from(ch));
    const { text, truncated, omitted } = buf.text();
    expect(truncated).toBe(true);
    expect(text.startsWith('abcde')).toBe(true);
    expect(text.endsWith('vwxyz')).toBe(true);
    expect(omitted).toBe(16);
  });
});
