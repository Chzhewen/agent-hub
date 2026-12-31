/**
 * 测试用的最小 SSH 服务：密码登录、几条固定命令、内存里的 SFTP。
 * core 的单元测试和插件的端到端测试共用，避免两处各写一份。
 */
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Server, utils } from 'ssh2';

export const TEST_SSH_PASSWORD = 'pw-测试';
export const TEST_SSH_USER = 'tester';

export interface TestSshServer {
  port: number;
  user: string;
  password: string;
  /** 服务端主机密钥的 OpenSSH 指纹。 */
  fingerprint: string;
  /** SFTP 里的文件，测试可以直接读写。 */
  files: Map<string, Buffer>;
  close(): Promise<void>;
}

/** 测试用的 SFTP 服务端只需要文件子集：fastGet / fastPut 会用到的那几个事件。 */
interface SftpServer {
  on(event: string, listener: (...args: never[]) => void): unknown;
  status(reqid: number, code: number, message?: string): void;
  handle(reqid: number, handle: Buffer): void;
  data(reqid: number, data: Buffer): void;
  attrs(reqid: number, attrs: Record<string, unknown>): void;
}

function attachSftp(sftp: SftpServer, files: Map<string, Buffer>): void {
  const F = utils.sftp.OPEN_MODE;
  const STATUS = utils.sftp.STATUS_CODE;
  const handles = new Map<string, string>();
  let seq = 0;
  const statOf = (path: string) => {
    const buf = files.get(path);
    if (!buf) return null;
    return { size: buf.length, uid: 0, gid: 0, atime: 0, mtime: 0, mode: 0o100644 };
  };

  sftp.on('OPEN', (reqid: number, filename: string, flags: number) => {
    const exists = files.has(filename);
    const writing = Boolean(flags & (F.WRITE | F.APPEND));
    if (flags & F.READ && !exists) return sftp.status(reqid, STATUS.NO_SUCH_FILE);
    if (flags & F.TRUNC || (writing && !exists)) files.set(filename, Buffer.alloc(0));
    const handle = `h${seq++}`;
    handles.set(handle, filename);
    sftp.handle(reqid, Buffer.from(handle));
  });
  sftp.on('READ', (reqid: number, handle: Buffer, offset: number, length: number) => {
    const buf = files.get(handles.get(handle.toString()) ?? '');
    if (!buf) return sftp.status(reqid, STATUS.NO_SUCH_FILE);
    if (offset >= buf.length) return sftp.status(reqid, STATUS.EOF);
    sftp.data(reqid, buf.subarray(offset, offset + length));
  });
  sftp.on('WRITE', (reqid: number, handle: Buffer, offset: number, data: Buffer) => {
    const path = handles.get(handle.toString());
    if (!path || !files.has(path)) return sftp.status(reqid, STATUS.FAILURE);
    const current = files.get(path)!;
    if (offset + data.length > current.length) {
      const grown = Buffer.alloc(offset + data.length);
      current.copy(grown);
      files.set(path, grown);
    }
    data.copy(files.get(path)!, offset);
    sftp.status(reqid, STATUS.OK);
  });
  sftp.on('CLOSE', (reqid: number, handle: Buffer) => {
    handles.delete(handle.toString());
    sftp.status(reqid, STATUS.OK);
  });
  sftp.on('FSTAT', (reqid: number, handle: Buffer) => {
    const stat = statOf(handles.get(handle.toString()) ?? '');
    if (!stat) return sftp.status(reqid, STATUS.NO_SUCH_FILE);
    sftp.attrs(reqid, stat);
  });
  for (const event of ['STAT', 'LSTAT']) {
    sftp.on(event, (reqid: number, path: string) => {
      const stat = statOf(path);
      if (!stat) return sftp.status(reqid, STATUS.NO_SUCH_FILE);
      sftp.attrs(reqid, stat);
    });
  }
}

export async function startTestSshServer(): Promise<TestSshServer> {
  const { private: hostKey, public: hostPublicKey } = utils.generateKeyPairSync('ed25519');
  const parsed = utils.parseKey(hostPublicKey);
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!key || key instanceof Error) throw new Error('无法解析测试用的主机密钥');
  const fingerprint = `SHA256:${createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '')}`;
  const files = new Map<string, Buffer>();

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    // 客户端在握手阶段拒绝指纹并断开时，服务端这边会收到 KEY_EXCHANGE_FAILED，属于预期
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === TEST_SSH_USER && ctx.password === TEST_SSH_PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec();
          // 真实服务端总会发退出状态，测试服务器也要照做
          const ok = (body: string) => {
            stream.exit(0);
            stream.end(body);
          };
          switch (info.command) {
            case 'echo hub-ok':
              ok('hub-ok\r\n');
              break;
            case 'uname -srm':
              ok('Linux 6.1.0 x86_64\r\n');
              break;
            case 'fail':
              stream.exit(3);
              stream.stderr.write('boom\n');
              stream.end();
              break;
            case 'big':
              ok('x'.repeat(50_000));
              break;
            case 'sleep':
              setTimeout(() => stream.end('late'), 1500);
              break;
            default:
              stream.end(`echo:${info.command}\n`);
          }
        });
        session.on('sftp', (acceptSftp) => attachSftp(acceptSftp() as unknown as SftpServer, files));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    user: TEST_SSH_USER,
    password: TEST_SSH_PASSWORD,
    fingerprint,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
