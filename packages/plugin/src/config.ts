/**
 * 插件配置。
 * 身份（平台地址、设备、同步凭证）按顺序找：环境变量 HUB_CONFIG 指定的文件 → 插件目录里的 hub.config.json → ~/.agent-hub/config.json（hub_bind 写入）。
 * 同步设置（间隔、是否自动同步）保存在这台设备自己的状态目录里，优先级高于身份配置里的值，重新导出插件也不会被冲掉。
 * 平台类型以环境变量 HUB_PLATFORM 为准（导出的 mcp.json 里会带上）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { activateDevice, decodeBindCode, sha256Hex } from '@hub/core';
import { PLATFORMS, SYNC_DEFAULT_INTERVAL_SEC, SYNC_MIN_INTERVAL_SEC, type Platform, type PluginConfig } from '@hub/shared';

/** 用这个环境变量换一个用户目录：测试时用，免得碰真实的配置和技能。 */
export const HOME_ENV = 'HUB_HOME';

export function homeDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env[HOME_ENV];
  return custom && custom.trim().length > 0 ? custom : homedir();
}

/** dist/server.mjs 的上一级就是插件根目录。 */
export function pluginRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}

export function userConfigPath(home = homedir()): string {
  return join(home, '.agent-hub', 'config.json');
}

/** 安装 Skill 使用独立的设备目录，未绑定时也不能回退到另一台设备。 */
export function installedDevice(): Pick<PluginConfig, 'deviceId' | 'platform'> | null {
  const file = join(pluginRoot(), 'installation.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

export function parseConfig(text: string): PluginConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const p = parsed as Partial<PluginConfig>;
  if (
    !p ||
    p.version !== 1 ||
    typeof p.endpoint !== 'string' ||
    !/^https?:\/\/\S+$/.test(p.endpoint) ||
    typeof p.deviceId !== 'string' ||
    !/^[A-Za-z0-9_-]{4,64}$/.test(p.deviceId) ||
    typeof p.syncKey !== 'string' ||
    p.syncKey.length < 20 ||
    !PLATFORMS.includes(p.platform as Platform)
  ) {
    return null;
  }
  return {
    version: 1,
    endpoint: p.endpoint.replace(/\/+$/, ''),
    deviceId: p.deviceId,
    syncKey: p.syncKey,
    platform: p.platform as Platform,
    intervalSec: normalizeInterval(p.intervalSec),
    autoSync: p.autoSync !== false,
    deviceName: typeof p.deviceName === 'string' ? p.deviceName : '',
  };
}

/** 每台设备一个状态目录：缓存的同步包、同步设置、主机指纹、落盘记录、审计日志。 */
export function stateDir(config: Pick<PluginConfig, 'deviceId'>, home = homedir()): string {
  return join(home, '.agent-hub', config.deviceId);
}

export interface SyncSettings {
  autoSync: boolean;
  intervalSec: number;
}

export const MAX_INTERVAL_SEC = 86_400;

export function settingsPath(config: Pick<PluginConfig, 'deviceId'>, home = homedir()): string {
  return join(stateDir(config, home), 'settings.json');
}

export function normalizeInterval(value: unknown): number {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num <= 0) return SYNC_DEFAULT_INTERVAL_SEC;
  return Math.max(SYNC_MIN_INTERVAL_SEC, Math.min(MAX_INTERVAL_SEC, num));
}

function loadSettings(config: Pick<PluginConfig, 'deviceId'>, home: string): Partial<SyncSettings> {
  try {
    const path = settingsPath(config, home);
    if (!existsSync(path)) return {};
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SyncSettings> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<SyncSettings> = {};
    if (typeof parsed.autoSync === 'boolean') out.autoSync = parsed.autoSync;
    if (parsed.intervalSec !== undefined) out.intervalSec = normalizeInterval(parsed.intervalSec);
    return out;
  } catch {
    return {};
  }
}

export function saveSettings(settings: SyncSettings, config: Pick<PluginConfig, 'deviceId'>, home = homedir()): string {
  const path = settingsPath(config, home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/** 在身份配置上套用设备自己的同步设置和环境变量里的平台类型。 */
export function withSettings(config: PluginConfig, env: NodeJS.ProcessEnv = process.env, home = homedir()): PluginConfig {
  const merged: PluginConfig = { ...config, ...loadSettings(config, home) };
  const platform = env.HUB_PLATFORM;
  if (platform && (PLATFORMS as readonly string[]).includes(platform)) merged.platform = platform as Platform;
  return merged;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, home = homeDir(env)): PluginConfig | null {
  const installed = installedDevice();
  if (installed) {
    const file = join(pluginRoot(), 'hub.config.json');
    if (!existsSync(file)) return null;
    const config = parseConfig(readFileSync(file, 'utf8'));
    if (!config || config.deviceId !== installed.deviceId || config.platform !== installed.platform) return null;
    return withSettings(config, { HUB_PLATFORM: installed.platform }, home);
  }
  const candidates = [env.HUB_CONFIG, join(pluginRoot(), 'hub.config.json'), userConfigPath(home)].filter(
    (path): path is string => typeof path === 'string' && path.length > 0,
  );
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    const identity = parseConfig(readFileSync(path, 'utf8'));
    if (identity) return withSettings(identity, env, home);
  }
  return null;
}

export function saveUserConfig(config: PluginConfig, home = homedir()): string {
  const installed = installedDevice();
  if (installed && (installed.deviceId !== config.deviceId || installed.platform !== config.platform)) {
    throw new Error('绑定码与安装包的设备或平台不匹配，请使用该设备的绑定码。');
  }
  const path = installed ? join(pluginRoot(), 'hub.config.json') : userConfigPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/** 用平台给的绑定码生成身份配置；自动同步开关和间隔取自绑定码，平台类型和本机设置按环境补齐。 */
export function configFromBindCode(code: string, env: NodeJS.ProcessEnv = process.env, home = homeDir(env)): PluginConfig {
  const payload = decodeBindCode(code);
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(payload.d) || !payload.k.startsWith('activate_')) throw new Error('请使用新导出的一次性绑定码');
  return withSettings(
    {
      version: 1,
      endpoint: payload.e,
      deviceId: payload.d,
      syncKey: payload.k,
      platform: 'zcode',
      intervalSec: normalizeInterval(payload.i),
      autoSync: payload.a ?? true,
      deviceName: '',
    },
    env,
    home,
  );
}

/** 各平台扫描用户级技能的目录。 */
export function skillsRoot(platform: Platform, home = homedir()): string {
  switch (platform) {
    case 'codex':
      return join(home, '.codex', 'skills');
    case 'dsh':
      return join(home, '.dsh', 'skills');
    case 'workbuddy':
      return join(home, '.workbuddy', 'skills');
    default:
      return join(home, '.zcode', 'skills');
  }
}

// 市场目录可能只读或被复制，长期凭证只保存在当前用户目录。
export async function activateConfig(config: PluginConfig, home: string, marketplace = false): Promise<PluginConfig> {
  if (!config.syncKey.startsWith('activate_')) return config;
  const stamp = sha256Hex(config.syncKey);
  const path = join(stateDir(config, home), 'identity.json');
  if (marketplace && existsSync(path)) {
    const text = readFileSync(path, 'utf8');
    const saved = parseConfig(text);
    if (saved && JSON.parse(text).stamp === stamp && saved.endpoint === config.endpoint && saved.deviceId === config.deviceId) {
      return { ...config, syncKey: saved.syncKey };
    }
  }
  const syncKey = await activateDevice(config.endpoint, config.deviceId, config.syncKey);
  const identity = { ...config, syncKey };
  if (marketplace) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = path + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify({ ...identity, stamp }), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  }
  return identity;
}
