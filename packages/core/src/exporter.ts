/**
 * 导出器：把设备凭证、插件程序和平台清单拼成对应 agent 平台可安装的插件包。
 * 导出包里永远不含任何主机或数据库的凭证，凭证只走同步通道。
 */
import { usesMarketplace, type Platform, type PluginConfig } from '@hub/shared';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { toBase64Url, utf8, fromBase64Url } from './crypto.ts';
import { GUIDE_SKILL_NAME, PLUGIN_NAME, guideSkillMarkdown } from './skillmd.ts';

import { CORE_VERSION } from './version.ts';

export const PLUGIN_VERSION = CORE_VERSION;
export const PLUGIN_DESCRIPTION =
  'Agent Hub：把平台上统一维护的 SSH 主机、数据库连接、技能与知识交给 agent 使用，并自动保持同步。';
export const MARKETPLACE_NAME = 'agent-hub-local';
/** 本地 MCP server 在包内的位置（单文件 ESM，用 node 直接运行）。 */
export const SERVER_ENTRY = 'dist/server.mjs';

/** 写进 mcp.json 的环境变量：插件据此知道自己跑在哪个平台上（技能落盘目录等）。 */
const PLATFORM_ENV = 'HUB_PLATFORM';

export interface ExportInput {
  platform: Platform;
  device: { id: string; name: string; intervalSec: number; autoSync: boolean };
  endpoint: string;
  syncKey: string;
  /** 已打包好的插件程序（dist/server.mjs 的内容）。 */
  serverBundle: Uint8Array;
  /** 插件在本机的安装目录；给了就把绝对路径写进 DSH 的 patch，否则留占位符。 */
  installDir?: string;
  /** 远程导出的 ZCode 市场按设备区分，避免与本机已有市场重名。 */
  marketplaceName?: string;
}

export interface ExportFile {
  path: string;
  data: Uint8Array | string;
}

export function pluginConfigOf(input: ExportInput): PluginConfig {
  return {
    version: 1,
    endpoint: input.endpoint.replace(/\/+$/, ''),
    deviceId: input.device.id,
    syncKey: input.syncKey,
    platform: input.platform,
    intervalSec: input.device.intervalSec,
    autoSync: input.device.autoSync,
    deviceName: input.device.name,
  };
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** 三平台共用的文件：程序、引导技能，以及（开了自动同步时的）同步配置。 */
function commonFiles(input: ExportInput): ExportFile[] {
  const files: ExportFile[] = [{ path: `${SERVER_ENTRY}`, data: input.serverBundle }];
  // 自动同步包带一次性激活码，手动安装由用户在本机绑定。
  if (input.device.autoSync) files.push({ path: 'hub.config.json', data: json(pluginConfigOf(input)) });
  files.push({ path: `skills/${GUIDE_SKILL_NAME}/SKILL.md`, data: guideSkillMarkdown() });
  files.push({
    path: 'README.md',
    data: [
      '# Agent Hub 插件',
      '',
      `平台地址：${input.endpoint.replace(/\/+$/, '')}`,
      `设备：${input.device.name}（${input.device.id}）`,
      '',
      '导出后请在 10 分钟内激活。SSH 和数据库凭证只在连接时由平台按设备授权提供。',
      input.device.autoSync
        ? `同步设置：每 ${input.device.intervalSec} 秒自动同步。可以在对话里让 agent 调用 hub_config 修改。`
        : '这个包没有内置同步配置。安装后把平台上的绑定码告诉 agent（"用这个绑定码绑定 Agent Hub"），或在终端运行 `node dist/server.mjs bind <绑定码>`。',
      '在解压根目录打开终端，运行下列命令获取本机安装信息（仅显示，不会修改配置文件）。',
      '`node agent-hub/dist/server.mjs install-info ' + input.platform + '`',
      input.platform === 'zcode'
        ? '在 ZCode 添加插件市场时，选择直接包含 marketplace.json 的文件夹。命令会输出这个文件夹的路径。'
        : input.platform === 'codex'
          ? '优先选择包含 marketplace.json 的文件夹添加本地市场。没有该入口时，可将命令输出加入当前用户的 .codex/config.toml。'
          : input.platform === 'workbuddy'
            ? '将输出中 mcpServers 下的 agent-hub 条目合并到当前用户 .workbuddy/mcp.json 的 mcpServers 中，保留其他连接器。重启 WorkBuddy 后新建会话。'
            : '将命令输出追加到当前用户 .dsh/profiles/desktop/cordis.patch.yml 的顶层数组，然后重启 DSH。',
      '检查状态：`node dist/server.mjs doctor`。',
      '',
    ].join('\n'),
  });
  return files;
}

function mcpServerConfig(platform: Platform): Record<string, unknown> {
  return {
    mcpServers: {
      [PLUGIN_NAME]: {
        type: 'stdio',
        command: 'node',
        args: [`\${CLAUDE_PLUGIN_ROOT}/${SERVER_ENTRY}`],
        env: { [PLATFORM_ENV]: platform },
      },
    },
  };
}

function manifestBase(): Record<string, unknown> {
  return {
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description: PLUGIN_DESCRIPTION,
    author: { name: 'Agent Hub' },
    license: 'MIT',
  };
}

/** 生成某个平台的插件目录内容（相对路径以插件根目录为基准）。 */
export function buildPluginFiles(input: ExportInput): ExportFile[] {
  const files = commonFiles(input);
  const skills = `./skills${input.platform === 'codex' ? '/' : ''}`;
  if (input.platform === 'zcode') {
    files.push({ path: '.zcode-plugin/plugin.json', data: json({ ...manifestBase(), skills, mcpServers: './.mcp.json' }) });
    files.push({ path: '.mcp.json', data: json(mcpServerConfig('zcode')) });
  } else if (input.platform === 'codex') {
    files.push({ path: '.codex-plugin/plugin.json', data: json({ ...manifestBase(), skills, mcpServers: './.mcp.json' }) });
    files.push({ path: '.mcp.json', data: json(mcpServerConfig('codex')) });
  } else if (input.platform === 'workbuddy') {
    // 独立设备标记让未绑定的手动安装包也不会误用其他客户端的全局凭证。
    files.push({ path: 'installation.json', data: json({ platform: input.platform, deviceId: input.device.id }) });
  } else {
    const hint = input.installDir
      ? '# 追加到 ~/.dsh/profiles/desktop/cordis.patch.yml 的顶层数组里，然后重启 DSH。'
      : '# 在解压根目录运行 node agent-hub/dist/server.mjs install-info dsh 生成本机配置，也可手动替换 %PLUGIN_DIR%。';
    files.push({ path: 'cordis.patch.yml', data: hint + '\n' + installConfig('dsh', input.installDir ?? '%PLUGIN_DIR%') + '\n' });
  }
  return files;
}

/** 插件在用户电脑上执行时，使用解压后的真实目录生成配置。 */
export function workBuddyServer(entry: string, command = 'node') {
  return { type: 'stdio', command, args: [entry], env: { HUB_PLATFORM: 'workbuddy' } };
}

export function installConfig(platform: 'codex' | 'dsh' | 'workbuddy', dir: string): string {
  const root = /^(?:[a-zA-Z]:[\\/]|\\\\)/.test(dir) ? dir.replace(/\\/g, '/') : dir;
  const entry = root + '/' + SERVER_ENTRY;
  if (platform === 'workbuddy') {
    return json({ mcpServers: { [PLUGIN_NAME]: workBuddyServer(entry) } });
  }
  if (platform === 'codex') {
    return [
      '[mcp_servers.agent-hub]',
      'command = "node"',
      `args = [${JSON.stringify(entry)}]`,
      'startup_timeout_sec = 30',
      '[mcp_servers.agent-hub.env]',
      'HUB_PLATFORM = "codex"',
    ].join('\n');
  }
  return [
    '- id: mcp-agent-hub',
    "  name: '@deepseek-ai/dsh-mcp-client'",
    '  config:',
    `    serverName: ${PLUGIN_NAME.replace(/-/g, '_')}`,
    '    transport: stdio',
    '    command: node',
    '    args:',
    `      - '${entry.replace(/'/g, "''")}'`,
    '    env:',
    `      ${PLATFORM_ENV}: dsh`,
    '    # ssh_exec 最长可等 15 分钟，默认的 60 秒会把长命令掐断',
    '    toolCallTimeoutMs: 900000',
  ].join('\n');
}

/** 插件市场清单：ZCode 与 Codex 各自认自己的格式。 */
export function buildMarketplace(platform: Platform, name = MARKETPLACE_NAME): Record<string, unknown> | null {
  if (!usesMarketplace(platform)) return null;
  if (platform === 'codex') {
    return {
      name,
      interface: { displayName: 'Agent Hub' },
      plugins: [
        {
          name: PLUGIN_NAME,
          source: { source: 'local', path: `./${PLUGIN_NAME}` },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Developer Tools',
        },
      ],
    };
  }
  // ZCode 只读取下面这些字段，其余一律忽略（publisherType 只认 official / community）
  return {
    name,
    plugins: [
      {
        name: PLUGIN_NAME,
        source: `./${PLUGIN_NAME}`,
        version: PLUGIN_VERSION,
        description: PLUGIN_DESCRIPTION,
        displayName: 'Agent Hub',
        category: 'developer-tools',
      },
    ],
  };
}

function pluginZipEntries(input: ExportInput): Zippable {
  const files: Zippable = {};
  for (const f of buildPluginFiles(input)) {
    files[`${PLUGIN_NAME}/${f.path}`] = typeof f.data === 'string' ? strToU8(f.data) : [f.data, { level: 6 }];
  }
  return files;
}

/** 只打插件本体；顶层目录是 agent-hub/。 */
export function zipPlugin(input: ExportInput): Uint8Array {
  return zipSync(pluginZipEntries(input), { level: 6 });
}

/**
 * 打成一个解压后就能直接添加的插件市场：根目录是 marketplace.json 和 agent-hub/，和导出目录的结构一样。
 * 只打插件本体的话，解压出来的文件夹里没有市场清单，添加时会报找不到清单。DSH 没有插件市场，只打插件本体。
 */
export function zipMarketplace(input: ExportInput): Uint8Array {
  // 下载的包可能解压到任意电脑，DSH 配置也必须使用可替换的目录占位符。
  const files = pluginZipEntries({ ...input, installDir: undefined });
  const marketplace = buildMarketplace(input.platform, input.marketplaceName);
  if (marketplace) files['marketplace.json'] = strToU8(`${JSON.stringify(marketplace, null, 2)}\n`);
  return zipSync(files, { level: 6 });
}

// ---------- 绑定码：导出时没开自动同步，之后在插件里补绑定时用 ----------

export interface BindPayload {
  v: 1;
  /** 平台地址。 */
  e: string;
  /** 设备 id。 */
  d: string;
  /** 同步凭证。 */
  k: string;
  /** 绑定后是否自动同步；缺省为是。 */
  a?: boolean;
  /** 自动同步间隔（秒）；缺省 300。 */
  i?: number;
}

export const BIND_CODE_PREFIX = 'hub1.';

export function encodeBindCode(payload: Omit<BindPayload, 'v'>): string {
  return BIND_CODE_PREFIX + toBase64Url(utf8(JSON.stringify({ v: 1, ...payload } satisfies BindPayload)));
}

export function decodeBindCode(code: string): BindPayload {
  const text = code.trim().replace(/^hub1\./, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(text)));
  } catch {
    throw new Error('绑定码格式不正确');
  }
  const p = parsed as Partial<BindPayload>;
  if (!p || typeof p.e !== 'string' || typeof p.d !== 'string' || typeof p.k !== 'string' || !/^https?:\/\//.test(p.e)) {
    throw new Error('绑定码内容不完整');
  }
  return {
    v: 1,
    e: p.e,
    d: p.d,
    k: p.k,
    ...(typeof p.a === 'boolean' ? { a: p.a } : {}),
    ...(typeof p.i === 'number' && Number.isFinite(p.i) ? { i: p.i } : {}),
  };
}
