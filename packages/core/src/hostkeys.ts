/**
 * 主机指纹记录（首次信任）：第一次连接记下指纹，之后指纹变了就拒绝。
 * 文件是 "host:port" → "SHA256:..." 的 JSON。
 */
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { HostKeyPolicy } from './ssh.ts';

export interface HostKeyVerdict {
  ok: boolean;
  /** 以前见过这台主机。 */
  known: boolean;
  /** 指纹与记录的不一致。 */
  changed: boolean;
  fingerprint: string;
}

export class HostKeyStore implements HostKeyPolicy {
  private readonly filePath: string;
  private entries = new Map<string, string>();
  /** 上次读到的文件状态（修改时间、大小、文件号）；和磁盘上不一致就重新读。 */
  private stamp = '';
  private dirty = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  private static key(host: string, port: number): string {
    return `${host.toLowerCase()}:${port}`;
  }

  /**
   * 文件被命令行或别的进程改过就重新读：人工清除指纹后，正在运行的插件不用重启就能生效。
   * 内存里还有没保存的修改时不重读，免得把它们冲掉。
   */
  private async load(): Promise<void> {
    if (this.dirty) return;
    try {
      const info = await stat(this.filePath, { bigint: true });
      const stamp = `${info.mtimeNs}:${info.size}:${info.ino}`;
      if (stamp === this.stamp) return;
      const parsed = JSON.parse(await readFile(this.filePath, 'utf8')) as Record<string, unknown>;
      const entries = new Map<string, string>();
      for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') entries.set(k, v);
      this.entries = entries;
      this.stamp = stamp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // 文件不存在（或被删掉）就是没有记录；其它读失败（损坏、被占用）保留内存里的记录
        this.entries = new Map();
        this.stamp = '';
      }
    }
  }

  known(host: string, port: number): Promise<string | null> {
    return this.load().then(() => this.entries.get(HostKeyStore.key(host, port)) ?? null);
  }

  /** 列出全部记录，供平台展示。 */
  async list(): Promise<Array<{ host: string; port: number; fingerprint: string }>> {
    await this.load();
    return [...this.entries].map(([key, fingerprint]) => {
      const index = key.lastIndexOf(':');
      return { host: key.slice(0, index), port: Number(key.slice(index + 1)), fingerprint };
    });
  }

  /** 实现插件的指纹策略接口。 */
  verify(host: string, port: number, fingerprint: string): Promise<boolean> {
    return this.check(host, port, fingerprint).then((v) => v.ok);
  }

  async check(host: string, port: number, fingerprint: string): Promise<HostKeyVerdict> {
    await this.load();
    const key = HostKeyStore.key(host, port);
    const recorded = this.entries.get(key);
    if (recorded === undefined) {
      this.entries.set(key, fingerprint);
      this.dirty = true;
      return { ok: true, known: false, changed: false, fingerprint };
    }
    return { ok: recorded === fingerprint, known: true, changed: recorded !== fingerprint, fingerprint };
  }

  /** 人工核实新指纹后更新记录。 */
  async pin(host: string, port: number, fingerprint: string): Promise<void> {
    await this.load();
    this.entries.set(HostKeyStore.key(host, port), fingerprint);
    this.dirty = true;
    await this.save();
  }

  /** 删除一条记录；返回是否真的删掉了。 */
  async forget(host: string, port: number): Promise<boolean> {
    await this.load();
    const removed = this.entries.delete(HostKeyStore.key(host, port));
    this.dirty = removed || this.dirty;
    await this.save();
    return removed;
  }

  get path(): string {
    return this.filePath;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.entries), null, 2), 'utf8');
    await rename(tmp, this.filePath);
    this.dirty = false;
    this.stamp = '';
  }
}
