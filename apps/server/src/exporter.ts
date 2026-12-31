/**
 * 把插件写到本机磁盘并打成 zip。
 * 目录布局：数据目录/plugins/<平台>/<设备 id>/{marketplace.json, agent-hub/, agent-hub.zip}
 * 同步凭证只可能出现在两个地方：开了自动同步的设备在 agent-hub/hub.config.json 里（随插件包走），
 * 没开的留在 数据目录/device-keys/<设备 id>.json（不进插件包，也不进市场目录），用来再次导出和查看绑定码。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  MARKETPLACE_NAME,
  PLUGIN_NAME,
  installConfig,
  buildMarketplace,
  buildPluginFiles,
  encodeBindCode,
  pluginConfigOf,
  zipMarketplace,
  type ExportInput,
} from '@hub/core';
import { usesMarketplace, type Device, type Platform } from '@hub/shared';
import { HttpError } from './http.ts';

export interface ExportDirs {
  /** 插件市场根目录（含 marketplace.json）。 */
  marketDir: string;
  /** 插件安装目录。 */
  installDir: string;
  zipPath: string;
  /**
   * 没开自动同步的设备：同步凭证的留存文件，不在插件包里。
   * 放在数据目录下而不是市场目录里：市场目录是要交给 agent 平台、可能被转发出去的，里面不能有凭证。
   */
  keyPath: string;
}

export interface ExportResult {
  dirs: ExportDirs;
  bindCode: string;
  /** 首次导出时才有：同步凭证只出现这一次。 */
  syncKey: string | null;
  /** 插件包里有没有带同步配置。 */
  embedded: boolean;
  steps: string[];
}

export function exportDirs(dataDir: string, platform: Platform, deviceId: string): ExportDirs {
  const marketDir = join(dataDir, 'plugins', platform, deviceId);
  return {
    marketDir,
    installDir: join(marketDir, PLUGIN_NAME),
    zipPath: join(marketDir, `${PLUGIN_NAME}.zip`),
    keyPath: join(dataDir, 'device-keys', `${deviceId}.json`),
  };
}

function readSyncKey(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { syncKey?: unknown };
    return typeof parsed.syncKey === 'string' ? parsed.syncKey : null;
  } catch {
    return null;
  }
}

/** 绑定码里带着平台地址、设备、凭证和这台设备的同步设置。 */
export function bindCodeFor(device: Device, endpoint: string, syncKey: string): string {
  return encodeBindCode({ e: endpoint, d: device.id, k: syncKey, a: device.autoSync, i: device.intervalSec });
}

/** 再次查看绑定码：从导出目录里留存的凭证取。 */
export function readExportedSyncKey(dirs: ExportDirs): string | null {
  return readSyncKey(join(dirs.installDir, 'hub.config.json')) ?? readSyncKey(dirs.keyPath);
}

/**
 * 导出。同步凭证的来源按优先级：调用方给的（刚创建或刚重置设备时）、磁盘上留存的（重新导出）。
 * 都没有就报 409，提示先重置凭证。
 */
export function exportPlugin(options: {
  local: boolean;
  dataDir: string;
  pluginBundlePath: string;
  publicEndpoint: string;
  device: Device;
  syncKey: string | null;
}): ExportResult {
  const { device } = options;
  if (!existsSync(options.pluginBundlePath)) {
    throw new HttpError(409, '插件程序还没有打包：在仓库根目录运行 pnpm build（或 pnpm dev）后再导出');
  }
  const dirs = exportDirs(options.dataDir, device.platform, device.id);
  const syncKey = options.syncKey ?? readExportedSyncKey(dirs);
  if (!syncKey) {
    throw new HttpError(409, '找不到这台设备的同步凭证：请先重置凭证再导出');
  }
  // 没开自动同步：插件包里不能带凭证。设备之前开过自动同步的话，把上一次留下的配置清掉
  if (!device.autoSync) rmSync(join(dirs.installDir, 'hub.config.json'), { force: true });
  const input: ExportInput = {
    platform: device.platform,
    device: { id: device.id, name: device.name, intervalSec: device.intervalSec, autoSync: device.autoSync },
    endpoint: options.publicEndpoint,
    syncKey,
    serverBundle: new Uint8Array(readFileSync(options.pluginBundlePath)),
    installDir: options.local ? dirs.installDir : undefined,
    marketplaceName: !options.local && usesMarketplace(device.platform) ? `agent-hub-${device.id.slice(-8)}` : MARKETPLACE_NAME,
  };
  for (const file of buildPluginFiles(input)) {
    const target = join(dirs.installDir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.data);
  }
  // 旧版本留下的文件不要残留在插件目录里
  rmSync(join(dirs.installDir, 'dist/server.cjs'), { force: true });
  mkdirSync(dirs.marketDir, { recursive: true });
  const marketplace = buildMarketplace(device.platform, input.marketplaceName);
  if (marketplace) writeFileSync(join(dirs.marketDir, 'marketplace.json'), `${JSON.stringify(marketplace, null, 2)}\n`);
  if (device.autoSync) rmSync(dirs.keyPath, { force: true });
  else {
    mkdirSync(dirname(dirs.keyPath), { recursive: true });
    writeFileSync(dirs.keyPath, `${JSON.stringify({ deviceId: device.id, endpoint: pluginConfigOf(input).endpoint, syncKey }, null, 2)}\n`);
  }
  // zip 和导出目录的结构一致：解压出来的文件夹可以直接添加为插件市场
  writeFileSync(dirs.zipPath, zipMarketplace(input));

  const bindCode = bindCodeFor(device, pluginConfigOf(input).endpoint, syncKey);
  return {
    dirs,
    bindCode,
    syncKey: options.syncKey,
    embedded: device.autoSync,
    steps: installSteps(device.platform, options.local ? dirs : null, input, bindCode),
  };
}

function installSteps(platform: Platform, dirs: ExportDirs | null, input: ExportInput, bindCode: string): string[] {
  const config = pluginConfigOf(input);
  const prepare = dirs ? [] : ['下载 ZIP，在运行插件的电脑上解压到一个独立文件夹。请保留解压后的文件夹。'];
  const needNode = `本机需要 Node 20 或更高版本（插件用 node 启动）。平台地址：${config.endpoint}`;
  const binding = [
    '这个插件包没有内置同步配置。安装后在对话里对 agent 说：',
    `　「用这个绑定码绑定 Agent Hub：${bindCode}」`,
    'agent 会调用 hub_bind 完成绑定和首次同步。',
  ];
  if (platform === 'zcode') {
    return [
      ...prepare,
      dirs
        ? `在 ZCode 里打开「插件市场 → 添加 → 添加插件市场」，粘贴本机市场目录：\n${dirs.marketDir}`
        : '在 ZCode 打开「插件市场 → 添加 → 添加插件市场」，点「选择目录」，选中解压后直接包含 marketplace.json 和 agent-hub 文件夹的那一层。',
      `在「个人 → ${input.marketplaceName}」里找到 Agent Hub，点击安装。`,
      ...(input.device.autoSync ? [] : binding),
      '新建一个任务，发送「列出我的 SSH 主机」。预期：agent 调用 ssh_hosts 工具并返回平台上的主机列表。',
      needNode,
    ];
  }
  if (platform === 'codex') {
    return [
      ...prepare,
      dirs
        ? `在 Codex 插件管理里添加本地市场目录 ${dirs.marketDir}，然后安装 Agent Hub。`
        : '在 Codex 插件管理里添加本地市场，选中解压后直接包含 marketplace.json 的文件夹，然后安装 Agent Hub。',
      ...(dirs
        ? ['如果没有添加本地市场的入口，将以下配置加入当前用户主目录下的 .codex/config.toml。', installConfig('codex', dirs.installDir)]
        : ['如果没有添加本地市场的入口，在解压根目录打开终端，运行安装卡片中的命令。将输出的配置加入当前用户主目录下的 .codex/config.toml。']),
      `用配置文件方式时，可将 ${dirs ? join(dirs.installDir, 'skills') : '解压后的 agent-hub/skills'} 中的引导技能复制到 ~/.codex/skills。`,
      ...(input.device.autoSync ? [] : binding),
      needNode,
    ];
  }
  if (platform === 'workbuddy') {
    return [
      ...prepare,
      ...(dirs ? ['复制下面的 MCP 配置。', installConfig('workbuddy', dirs.installDir)]
        : ['在解压根目录打开终端，运行安装卡片中的命令生成本机 MCP 配置。']),
      '将输出中的 agent-hub 条目合并到用户主目录下 .workbuddy/mcp.json 的 mcpServers 中，保留其他连接器。文件不存在时可直接保存完整 JSON。',
      '重启 WorkBuddy 桌面版，在连接器中查看 agent-hub。首次连接时如有授权提示，请核对后确认。',
      ...(input.device.autoSync ? [] : binding),
      '同步后可在用户主目录的 .workbuddy/skills 中查看 hub-index 和 hub-guide。',
      needNode,
    ];
  }
  return [
    ...prepare,
    dirs
      ? `打开 ${join(dirs.installDir, 'cordis.patch.yml')}，把里面的条目追加到 ~/.dsh/profiles/desktop/cordis.patch.yml 的顶层数组。`
      : '在解压根目录打开终端，运行安装卡片中的命令。将输出的配置追加到当前用户主目录下 .dsh/profiles/desktop/cordis.patch.yml 的顶层数组。',
    '重启 DSH。新会话里会出现 mcp__agent_hub__ 开头的工具。',
    '技能（能力目录、hub- 引导）会在插件第一次同步时写进 ~/.dsh/skills。',
    ...(input.device.autoSync ? [] : binding),
    needNode,
  ];
}
