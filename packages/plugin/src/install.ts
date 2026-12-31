/** 由安装 Skill 显式调用。安装文件与设备隔离，客户端配置只增加当前用户的 MCP 条目。 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { parse as parseYaml } from 'yaml';
import { fetchManifest, installConfig, workBuddyServer } from '@hub/core';
import { PLATFORM_LABELS, PLATFORMS, type Platform } from '@hub/shared';
import { activateConfig, homeDir, parseConfig } from './config.ts';
import { HubRuntime } from './runtime.ts';

type Installation = { platform: Platform; deviceId: string; autoSync: boolean };
type Dict = Record<string, unknown>;
function object(value: unknown): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('配置格式不兼容，已停止。');
  return value as Dict;
}

function checkExisting(value: unknown, entry: string) {
  const args = object(value).args;
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== 'string' || resolve(args[0]) !== entry) {
    throw new Error('已有同名 MCP 服务指向其他位置，请先在客户端检查原有配置。');
  }
}

function textAt(file: string) {
  if (!existsSync(file)) return '';
  if (!lstatSync(file).isFile()) throw new Error('配置路径不是普通文件，已停止。');
  return readFileSync(file, 'utf8');
}

function parse<T>(reader: (s: string) => T, text: string): T {
  try {
    return reader(text.replace(/^\uFEFF/, ''));
  } catch {
    // 解析器的原始错误可能包含其它服务的凭证。
    throw new Error('无法解析客户端配置，请先检查配置文件格式。');
  }
}

export function mergeClientConfig(platform: Platform, original: string, dir: string, home: string): string {
  const entry = join(dir, 'dist', 'server.mjs');
  const append = (text: string) => original + (original.endsWith('\n') ? '' : '\n') + text + '\n';
  if (platform === 'zcode' || platform === 'workbuddy') {
    const root = object(parse(JSON.parse, original.trim() ? original : '{}'));
    const servers = platform === 'workbuddy'
      ? object(root.mcpServers ??= {})
      : object(object(root.mcp ??= {}).servers ??= {});
    if (Object.hasOwn(servers, 'agent-hub')) {
      checkExisting(servers['agent-hub'], entry);
      return original;
    }
    // ZCode 开启原生配置后会整体忽略同作用域的 .agents/mcp.json。
    if (platform === 'zcode' && !Object.keys(servers).length) {
      const shared = textAt(join(home, '.agents', 'mcp.json'));
      if (shared.trim() && Object.keys(object(object(parse(JSON.parse, shared)).mcpServers ?? {})).length) {
        throw new Error('检测到共享 MCP 配置。请使用原插件市场方式安装，避免其他服务失效。');
      }
    }
    servers['agent-hub'] = platform === 'workbuddy'
      ? workBuddyServer(entry, process.execPath)
      : { command: process.execPath, args: [entry], env: { HUB_PLATFORM: platform } };
    return JSON.stringify(root, null, 2) + '\n';
  }
  if (platform === 'codex') {
    const servers = object(parse(parseToml, original).mcp_servers ?? {});
    if (Object.hasOwn(servers, 'agent-hub')) {
      checkExisting(servers['agent-hub'], entry);
      return original;
    }
    const next = append(installConfig('codex', dir).replace('command = "node"', () => 'command = ' + JSON.stringify(process.execPath)));
    checkExisting(object(parse(parseToml, next).mcp_servers)['agent-hub'], entry);
    return next;
  }
  const entries = parse(parseYaml, original) ?? [];
  if (!Array.isArray(entries)) throw new Error('DSH 配置需要顶层数组，已停止。');
  const existing = entries.find((item) => item?.id === 'mcp-agent-hub' || item?.config?.serverName === 'agent_hub');
  if (existing) {
    checkExisting(existing.config, entry);
    return original;
  }
  const patch = installConfig('dsh', dir).replace('command: node', () => 'command: ' + JSON.stringify(process.execPath));
  const next = original.trim() === '[]' ? patch + '\n' : append(patch);
  const updated = parse(parseYaml, next);
  if (!Array.isArray(updated) || updated.length !== entries.length + 1) throw new Error('DSH 配置写入校验失败。');
  checkExisting(updated.at(-1)?.config, entry);
  return next;
}

function atomicWrite(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function installFromSkill(spec: Installation) {
  const { platform, deviceId, autoSync } = spec;
  if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('需要 Node.js 20 或更新版本。');
  if (!PLATFORMS.includes(platform) || !/^dev_[a-z0-9]+$/i.test(deviceId)) throw new Error('安装包设备信息无效。');
  const home = homeDir();
  const dir = join(home, '.agent-hub', 'installed', platform, deviceId);
  const file = {
    zcode: join(home, '.zcode', 'cli', 'config.json'),
    codex: join(process.env.CODEX_HOME || join(home, '.codex'), 'config.toml'),
    dsh: join(home, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    workbuddy: join(home, '.workbuddy', 'mcp.json'),
  }[platform];
  const original = textAt(file);
  const next = mergeClientConfig(platform, original, dir, home);
  const source = fileURLToPath(import.meta.url);
  const identity = join(dir, 'hub.config.json');
  let config = autoSync ? parseConfig(textAt(join(dirname(source), 'hub.config.json'))) : null;
  if (autoSync && (!config || config.deviceId !== deviceId || config.platform !== platform)) {
    throw new Error('同步配置缺失或设备不匹配，请重新下载完整安装包。');
  }
  if (config) {
    try {
      config = await activateConfig(config, home);
      await fetchManifest(config.endpoint, deviceId, config.syncKey);
    } catch {
      throw new Error('设备验证失败，请检查网络和平台地址。激活码仅可使用一次，10 分钟后需重新导出。未更改本机配置。');
    }
  }
  if (original !== textAt(file)) throw new Error('客户端配置正在变更，请重试。');
  if (next !== original && existsSync(file)) {
    const backup = file + '.agent-hub-' + Date.now() + '.bak';
    writeFileSync(backup, original, { mode: 0o600, flag: 'wx' });
    console.log('已备份原配置', backup);
  }
  const undo: Array<() => void> = [];
  const put = (path: string, data: string | Buffer | null) => {
    const old = existsSync(path) ? readFileSync(path) : null;
    if (data === null) rmSync(path, { force: true });
    else atomicWrite(path, data);
    undo.push(() => old ? atomicWrite(path, old) : rmSync(path, { force: true }));
  };
  try {
    put(join(dir, 'dist', 'server.mjs'), readFileSync(source));
    put(join(dir, 'installation.json'), JSON.stringify(spec));
    put(identity, config ? JSON.stringify(config) : null);
    if (next !== original) put(file, next);
  } catch (err) {
    for (const restore of undo.reverse()) restore();
    throw err;
  }
  console.log(PLATFORM_LABELS[platform], '已安装 Agent Hub，请重启客户端并新建会话。');
  if (config) {
    const runtime = new HubRuntime(config, home);
    const outcome = await runtime.syncNow('安装');
    if (outcome.status === 'error' || runtime.snapshot.lastError) throw new Error('已安装，但首次同步未完成。请在客户端调用 hub_status 检查。');
    console.log('设备验证和同步成功。');
  } else {
    console.log('未启用自动同步。请用此设备的绑定码完成绑定。');
  }
}
