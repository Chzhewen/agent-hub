/**
 * 插件的运行时：从平台同步能力数据、缓存、把技能落到本机、记录审计。
 * 同步包在磁盘上保持加密状态（和传输时一样），用的时候才在内存里解密。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  HostKeyStore,
  SyncAuthError,
  fetchBundleSealed,
  fetchManifest,
  fetchTarget,
  materializeSkills,
  openPayload,
  sendAck,
  skillsFromBundle,
} from '@hub/core';
import { usesMarketplace, type PluginConfig, type SyncBundle } from '@hub/shared';
import { activateConfig, normalizeInterval, saveSettings, settingsPath, skillsRoot, stateDir, type SyncSettings } from './config.ts';

export interface RuntimeState {
  version: 1;
  lastSyncAt: number | null;
  lastAttemptAt: number | null;
  lastVersion: number | null;
  lastError: string | null;
  materializedVersion: number | null;
  materializedDir: string | null;
}

export type SyncStatus = 'ok' | 'unchanged' | 'error' | 'timeout';

export interface SyncOutcome {
  status: SyncStatus;
  message: string;
  version?: number;
  previousVersion?: number | null;
  counts?: { sshHosts: number; dbConnections: number; skills: number; knowledge: number };
}

export interface AuditEntry {
  at: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  durationMs: number;
  detail?: string;
}

const STARTUP_TIMEOUT_MS = 6_000;
const AUDIT_MAX_BYTES = 5_000_000;

function emptyState(): RuntimeState {
  return { version: 1, lastSyncAt: null, lastAttemptAt: null, lastVersion: null, lastError: null, materializedVersion: null, materializedDir: null };
}

export function appendAudit(dir: string, entry: AuditEntry): void {
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'audit.jsonl');
    if (existsSync(path) && statSync(path).size > AUDIT_MAX_BYTES) renameSync(path, `${path}.1`);
    appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch {
    // 审计写不进去不应该影响工具本身
  }
}

export class HubRuntime {
  private readonly home: string;
  private cfg: PluginConfig;
  readonly dir: string;
  readonly skillsDir: string;
  readonly hostKeys: HostKeyStore;
  private bundle: SyncBundle | null = null;
  private state: RuntimeState = emptyState();
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<SyncOutcome> | null = null;

  constructor(config: PluginConfig, home = homedir()) {
    this.home = home;
    this.cfg = config;
    this.dir = stateDir(config, home);
    this.skillsDir = skillsRoot(config.platform, home);
    this.hostKeys = new HostKeyStore(join(this.dir, 'known_hosts.json'));
    this.loadState();
    if (!config.syncKey.startsWith('activate_')) this.loadCachedBundle();
  }

  get config(): PluginConfig {
    return this.cfg;
  }

  /** 设备自己的同步设置文件的位置。 */
  get settingsPath(): string {
    return settingsPath(this.cfg, this.home);
  }

  /** 当前持有的能力数据（内存里已解密）。 */
  get current(): SyncBundle | null {
    return this.bundle;
  }

  get snapshot(): Readonly<RuntimeState> {
    return this.state;
  }

  /** 修改同步间隔或自动同步开关：立即生效，并写入这台设备的设置文件。 */
  async configure(patch: Partial<SyncSettings>): Promise<SyncSettings> {
    const next: SyncSettings = {
      autoSync: patch.autoSync ?? this.cfg.autoSync,
      intervalSec: patch.intervalSec === undefined ? this.cfg.intervalSec : normalizeInterval(patch.intervalSec),
    };
    this.cfg = { ...this.cfg, ...next };
    this.startAutoSync();
    saveSettings(next, this.cfg, this.home);
    return next;
  }

  /** 启动：等一小会儿让首次同步完成，超时就先用缓存。 */
  async init(): Promise<SyncOutcome> {
    const syncing = this.syncNow('启动');
    const timeout = new Promise<SyncOutcome>((resolve) => {
      const timer = setTimeout(
        () => resolve({ status: 'timeout', message: `启动同步超过 ${STARTUP_TIMEOUT_MS / 1000} 秒，先用缓存的数据；同步会在后台继续。`, version: this.state.lastVersion ?? undefined }),
        STARTUP_TIMEOUT_MS,
      );
      timer.unref();
    });
    return Promise.race([syncing, timeout]);
  }

  startAutoSync(): void {
    this.stopAutoSync();
    if (!this.cfg.autoSync) return;
    this.timer = setInterval(() => {
      void this.syncNow('定时');
    }, this.cfg.intervalSec * 1000);
    this.timer.unref();
  }

  stopAutoSync(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 并发调用只会触发一次实际同步。 */
  syncNow(reason: string): Promise<SyncOutcome> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doSync(reason).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /** 等正在进行的同步（含技能落盘）结束；没有同步在进行时立即返回。 */
  whenSettled(): Promise<void> {
    return this.inflight ? this.inflight.then(() => undefined) : Promise.resolve();
  }

  private async doSync(reason: string): Promise<SyncOutcome> {
    this.state.lastAttemptAt = Date.now();
    try {
      this.cfg = await activateConfig(this.cfg, this.home, true);
      const { endpoint, deviceId, syncKey } = this.cfg;
      const manifest = await fetchManifest(endpoint, deviceId, syncKey);
      if (this.bundle && manifest.v === this.bundle.v) {
        // 版本没变，但上次技能落盘失败的话借这次补上
        if (this.state.materializedVersion !== this.bundle.v) await this.materialize(this.bundle);
        this.state.lastSyncAt = Date.now();
        this.state.lastError = null;
        this.saveState();
        return { status: 'unchanged', message: `平台版本 ${manifest.v}，与本机一致。`, version: manifest.v };
      }
      const previousVersion = this.bundle?.v ?? null;
      const sealed = await fetchBundleSealed(endpoint, deviceId, syncKey);
      const bundle = openPayload<SyncBundle>('bundle', deviceId, syncKey, sealed);
      // 先落盘再切换：中途失败时下次还能用旧的缓存
      mkdirSync(this.dir, { recursive: true });
      const tmp = join(this.dir, `bundle.sealed.${process.pid}.tmp`);
      writeFileSync(tmp, sealed, { mode: 0o600 });
      renameSync(tmp, join(this.dir, 'bundle.sealed'));
      let materializeNote = '';
      try {
        await this.materialize(bundle);
      } catch (err) {
        materializeNote = `；技能落盘失败：${err instanceof Error ? err.message : String(err)}`;
      }
      // 技能落完盘才对外可见，使用者不会读到写了一半的技能目录
      this.bundle = bundle;
      try {
        await sendAck(endpoint, deviceId, syncKey, { v: bundle.v, status: 'ok', agentVersion: undefined });
      } catch {
        // 回执失败不影响本机数据
      }
      this.state.lastSyncAt = Date.now();
      this.state.lastVersion = bundle.v;
      this.state.lastError = materializeNote ? materializeNote.slice(1) : null;
      this.saveState();
      const counts = { sshHosts: bundle.sshHosts.length, dbConnections: bundle.dbConnections.length, skills: bundle.skills.length, knowledge: bundle.knowledge.length };
      return {
        status: 'ok',
        message: `${reason}同步完成：版本 ${previousVersion === null ? '(首次)' : `${previousVersion} → ${bundle.v}`}。`,
        version: bundle.v,
        previousVersion,
        counts,
      };
    } catch (err) {
      const { endpoint, deviceId, syncKey } = this.cfg;
      const auth = err instanceof SyncAuthError && err.status === 401;
      const reasonText = err instanceof Error ? err.message : String(err);
      this.state.lastError = auth ? `${reasonText}。请到平台的"导出与设备"里重置这台设备的凭证，然后重新导出插件。` : reasonText;
      if (auth) this.discardCache();
      this.saveState();
      if (!auth && !syncKey.startsWith('activate_')) {
        try {
          await sendAck(endpoint, deviceId, syncKey, { v: this.state.lastVersion ?? 0, status: 'error', message: reasonText.slice(0, 300) });
        } catch {
          // 平台不可达时回执也发不出去
        }
      }
      return { status: 'error', message: this.state.lastError, version: this.state.lastVersion ?? undefined };
    }
  }

  private discardCache(): void {
    this.stopAutoSync();
    this.bundle = null;
    this.state.materializedVersion = null;
    this.state.lastVersion = null;
    try { rmSync(join(this.dir, 'bundle.sealed'), { force: true }); } catch {
      this.state.lastError = '设备失效，请手动清理本机缓存后重新安装';
    }
  }

  // 每次建连实时验证，网络失败也不回退到缓存。
  async target<K extends 'ssh' | 'db'>(kind: K, id: string) {
    try {
      return await fetchTarget(this.cfg, kind, id);
    } catch (err) {
      if (err instanceof SyncAuthError && err.status === 401) {
        this.state.lastError = '设备授权已失效，请重新导出安装';
        this.discardCache();
        this.saveState();
      }
      throw err;
    }
  }

  /** 把技能写到平台的用户级技能目录；版本没变就不重复写。 */
  private async materialize(bundle: SyncBundle): Promise<void> {
    if (this.state.materializedVersion === bundle.v) return;
    const items = skillsFromBundle(bundle, { includeGuide: !usesMarketplace(this.cfg.platform), platform: this.cfg.platform });
    const result = await materializeSkills(this.skillsDir, join(this.dir, 'materialized.json'), items);
    // 个别附属文件写不进去不影响其余内容，但要在日志里留下痕迹
    for (const problem of result.errors) process.stderr.write(`[agent-hub] 附属文件没有写入：${problem}\n`);
    this.state.materializedVersion = bundle.v;
    this.state.materializedDir = result.root;
  }

  private loadState(): void {
    try {
      const path = join(this.dir, 'state.json');
      if (!existsSync(path)) return;
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<RuntimeState>;
      this.state = { ...emptyState(), ...parsed, version: 1 };
    } catch {
      this.state = emptyState();
    }
  }

  private saveState(): void {
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = join(this.dir, `state.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      renameSync(tmp, join(this.dir, 'state.json'));
    } catch {
      // 状态写不进去时内存里的值仍然可用
    }
  }

  private loadCachedBundle(): void {
    try {
      const path = join(this.dir, 'bundle.sealed');
      if (!existsSync(path)) return;
      const cached = openPayload<SyncBundle>('bundle', this.cfg.deviceId, this.cfg.syncKey, new Uint8Array(readFileSync(path)));
      if (cached.sshHosts.some((h) => h.password || h.privateKey || h.passphrase) || cached.dbConnections.some((c) => c.password)) {
        rmSync(path, { force: true });
        return;
      }
      this.bundle = cached;
    } catch {
      this.bundle = null;
    }
  }
}
