/**
 * 命令行：doctor / bind / sync / config。
 * 给人在终端里排查和补绑定时用；agent 平台加载插件走 MCP 模式，不经过这里。
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CORE_VERSION, installConfig, skillsFromBundle } from '@hub/core';
import { PLATFORMS, PLATFORM_LABELS, SYNC_MIN_INTERVAL_SEC, usesMarketplace, type Platform } from '@hub/shared';
import { PluginMain, UNBOUND_MESSAGE } from './app.ts';
import { homeDir, pluginRoot } from './config.ts';
import { describeError, formatTime } from './format.ts';
import type { HubRuntime, SyncOutcome } from './runtime.ts';

export interface CliIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

const ENTRY = 'node dist/server.mjs';

const HELP = [
  `Agent Hub 插件 ${CORE_VERSION}`,
  '',
  '用法：',
  `  ${ENTRY}                                   以 MCP 服务方式启动（agent 平台加载插件时用）`,
  `  ${ENTRY} install-info <${PLATFORMS.join('|')}>  显示本机市场路径或配置，不修改文件`,
  `  ${ENTRY} doctor                            检查绑定、同步状态和平台连通性`,
  `  ${ENTRY} bind <绑定码> [--platform ${PLATFORMS.join('|')}] [--force]   用平台给的绑定码绑定这台设备`,
  `  ${ENTRY} sync                              立即同步一次`,
  `  ${ENTRY} config                            查看这台设备的同步设置`,
  `  ${ENTRY} config set [--interval <秒>] [--auto on|off]           修改同步间隔或自动同步开关`,
  `  ${ENTRY} hostkeys                                   列出这台设备记录的主机指纹`,
  `  ${ENTRY} hostkeys forget <主机> [端口]              主机重装或换钥、人工核实后清除旧指纹`,
  `  ${ENTRY} --version`,
  '',
  '退出码：0 正常，1 检查到问题或执行失败，2 命令写错了。',
].join('\n');

type Print = (text?: string) => void;

function parseFlags(args: string[]): { values: Record<string, string>; positional: string[] } {
  const values: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      values[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`"${arg}" 后面要跟一个值`);
    values[arg.slice(2)] = next;
    i++;
  }
  return { values, positional };
}

function parseSwitch(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (['on', 'true', '1', 'yes', '开'].includes(v)) return true;
  if (['off', 'false', '0', 'no', '关'].includes(v)) return false;
  throw new Error(`开关只能填 on 或 off，收到的是"${value}"`);
}

function parsePlatform(value: string | undefined): Platform | null {
  if (value === undefined) return null;
  if ((PLATFORMS as readonly string[]).includes(value)) return value as Platform;
  throw new Error(`平台只能是 ${PLATFORMS.join('、')}，收到的是"${value}"`);
}

function syncSummary(outcome: SyncOutcome): string {
  switch (outcome.status) {
    case 'ok':
      return `同步成功，已更新到版本 ${outcome.version}${outcome.previousVersion === null || outcome.previousVersion === undefined ? '（首次）' : `（原版本 ${outcome.previousVersion}）`}`;
    case 'unchanged':
      return `同步成功，平台版本 ${outcome.version} 与本机一致`;
    case 'timeout':
      return `同步超时：${outcome.message}`;
    default:
      return `同步失败：${outcome.message}`;
  }
}

function describeData(rt: HubRuntime): string {
  const data = rt.current;
  const state = rt.snapshot;
  if (!data) return '本机缓存：无（还没有成功同步过）';
  return `本机缓存：版本 ${data.v}，同步于 ${formatTime(state.lastSyncAt)}，主机 ${data.sshHosts.length}、连接 ${data.dbConnections.length}、技能 ${data.skills.length}、知识 ${data.knowledge.length}`;
}

function describeSkills(rt: HubRuntime): string {
  const data = rt.current;
  if (!data) return `技能目录：${rt.skillsDir}（还没有数据可落盘）`;
  const items = skillsFromBundle(data, { includeGuide: !usesMarketplace(rt.config.platform), platform: rt.config.platform });
  const present = items.filter((item) => existsSync(join(rt.skillsDir, item.dir, 'SKILL.md'))).length;
  return `技能目录：${rt.skillsDir}（已落盘 ${present}/${items.length} 个 hub- 开头的技能）`;
}

async function doctor(out: Print, env: NodeJS.ProcessEnv, home: string): Promise<number> {
  out(`Agent Hub 插件 ${CORE_VERSION}（Node ${process.version}，${process.platform} ${process.arch}）`);
  out(`插件目录：${pluginRoot()}`);
  out(`数据目录：${join(home, '.agent-hub')}`);
  let rt: HubRuntime;
  try {
    rt = new PluginMain(env, home).runtime();
  } catch (err) {
    out();
    out(`绑定：未绑定 — ${describeError(err)}`);
    return 1;
  }
  const config = rt.config;
  out(`绑定：设备 ${config.deviceId}${config.deviceName ? `（${config.deviceName}）` : ''} → ${config.endpoint}`);
  out(`平台类型：${PLATFORM_LABELS[config.platform]}；同步设置：自动同步${config.autoSync ? '开' : '关'}，间隔 ${config.intervalSec} 秒`);
  out(describeData(rt));
  out(describeSkills(rt));
  if (rt.snapshot.lastError) out(`最近一次错误：${rt.snapshot.lastError}`);
  out();
  out(`正在连接平台 ${config.endpoint} …`);
  const outcome = await rt.syncNow('诊断');
  out(`同步：${syncSummary(outcome)}`);
  out(describeData(rt));
  out(describeSkills(rt));
  const ok = outcome.status === 'ok' || outcome.status === 'unchanged';
  out();
  out(ok ? '结果：正常' : '结果：有问题，见上面的说明');
  return ok ? 0 : 1;
}

async function bind(args: string[], out: Print, env: NodeJS.ProcessEnv, home: string): Promise<number> {
  const { values, positional } = parseFlags(args);
  const code = positional[0];
  if (!code) throw new Error(`用法：${ENTRY} bind <绑定码> [--platform ${PLATFORMS.join('|')}] [--force]`);
  const main = new PluginMain(env, home);
  let existing;
  try {
    existing = main.runtime().config;
  } catch {
    existing = null;
  }
  if (existing && !values.force) {
    out(`这台设备已经绑定到 ${existing.endpoint}（设备 ${existing.deviceId}）。确认要换绑请加 --force。`);
    return 1;
  }
  const rt = await main.bind(code, parsePlatform(values.platform));
  out(`绑定成功：设备 ${rt.config.deviceId} → ${rt.config.endpoint}（${PLATFORM_LABELS[rt.config.platform]}）`);
  const outcome = await rt.syncNow('绑定后');
  out(syncSummary(outcome));
  out(describeData(rt));
  out(describeSkills(rt));
  return outcome.status === 'ok' || outcome.status === 'unchanged' ? 0 : 1;
}

async function sync(out: Print, env: NodeJS.ProcessEnv, home: string): Promise<number> {
  const rt = new PluginMain(env, home).runtime();
  const outcome = await rt.syncNow('手动');
  out(syncSummary(outcome));
  out(describeData(rt));
  out(describeSkills(rt));
  return outcome.status === 'ok' || outcome.status === 'unchanged' ? 0 : 1;
}

async function config(args: string[], out: Print, env: NodeJS.ProcessEnv, home: string): Promise<number> {
  const action = args[0] ?? 'show';
  const rt = new PluginMain(env, home).runtime();
  if (action === 'set') {
    const { values } = parseFlags(args.slice(1));
    if (values.interval === undefined && values.auto === undefined) throw new Error('至少要给一个要改的项：--interval <秒> 或 --auto on|off');
    await rt.configure({
      intervalSec: values.interval === undefined ? undefined : Number(values.interval),
      autoSync: values.auto === undefined ? undefined : parseSwitch(values.auto),
    });
    out('已保存。');
  } else if (action !== 'show') {
    throw new Error(`config 只支持 show 和 set，收到的是"${action}"`);
  }
  out(`自动同步：${rt.config.autoSync ? '开' : '关'}`);
  out(`同步间隔：${rt.config.intervalSec} 秒（最小 ${SYNC_MIN_INTERVAL_SEC}）`);
  out(`设置文件：${rt.settingsPath}`);
  return 0;
}

/** 主机指纹是这台设备自己记的（平台上看不到），所以清除命令放在插件里。 */
async function hostkeys(args: string[], out: Print, env: NodeJS.ProcessEnv, home: string): Promise<number> {
  const rt = new PluginMain(env, home).runtime();
  const action = args[0] ?? 'list';
  if (action === 'list') {
    const entries = await rt.hostKeys.list();
    out(`已记录 ${entries.length} 台主机的主机指纹（${rt.hostKeys.path}）：`);
    for (const entry of entries) out(`  ${entry.host}:${entry.port}  ${entry.fingerprint}`);
    return 0;
  }
  if (action === 'forget') {
    const host = args[1];
    const port = Number(args[2] ?? 22);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error(`用法：${ENTRY} hostkeys forget <主机> [端口，默认 22]`);
    const removed = await rt.hostKeys.forget(host, port);
    out(removed ? `已清除 ${host}:${port} 的指纹记录，下次连接会重新记录。` : `没有 ${host}:${port} 的指纹记录。`);
    return removed ? 0 : 1;
  }
  throw new Error(`hostkeys 只支持 list 和 forget，收到的是"${action}"`);
}

export async function runCli(command: string, args: string[], io: CliIO, env: NodeJS.ProcessEnv = process.env, home = homeDir(env)): Promise<number> {
  const out: Print = (text = '') => io.stdout(`${text}\n`);
  try {
    switch (command) {
      case 'help':
        out(HELP);
        return 0;
      case 'version':
        out(CORE_VERSION);
        return 0;
      case 'install-info': {
        const platform = parsePlatform(args[0]);
        if (!platform) throw new Error(`用法：${ENTRY} install-info <${PLATFORMS.join('|')}>`);
        const root = pluginRoot();
        if (platform === 'zcode') {
          if (!existsSync(join(dirname(root), 'marketplace.json'))) throw new Error('缺少 marketplace.json，请完整解压市场 ZIP。');
          out(dirname(root));
        } else {
          out(installConfig(platform, root));
        }
        return 0;
      }
      case 'doctor':
        return await doctor(out, env, home);
      case 'bind':
        return await bind(args, out, env, home);
      case 'sync':
        return await sync(out, env, home);
      case 'config':
        return await config(args, out, env, home);
      case 'hostkeys':
        return await hostkeys(args, out, env, home);
      default:
        io.stderr(`不认识的命令：${command}\n\n${HELP}\n`);
        return 2;
    }
  } catch (err) {
    io.stderr(`${err instanceof Error && err.message === UNBOUND_MESSAGE ? '' : '出错了：'}${describeError(err)}\n`);
    return 1;
  }
}
