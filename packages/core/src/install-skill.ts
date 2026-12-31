import { strToU8, zipSync, type Zippable } from 'fflate';
import { PLATFORM_LABELS, type Platform } from '@hub/shared';
import { pluginConfigOf, type ExportInput } from './exporter.ts';
import { skillMarkdown } from './skillmd.ts';

const targets: Record<Platform, string> = {
  zcode: '当前用户的 .zcode/cli/config.json（mcp.servers）',
  codex: '当前用户的 .codex/config.toml（设置了 CODEX_HOME 时使用该目录）',
  dsh: '当前用户的 .dsh/profiles/desktop/cordis.patch.yml',
  workbuddy: '当前用户的 .workbuddy/mcp.json（mcpServers），保留其他连接器',
};

/** 安装 Skill 独立于市场包。将设备配置与交给模型阅读的说明分开。 */
export function zipInstallSkill(input: ExportInput): Uint8Array {
  const { platform, device } = input;
  const label = PLATFORM_LABELS[platform];
  const name = `install-agent-hub-${platform}`;
  const body = [
    `# 在 ${label} 安装 Agent Hub`,
    '',
    `仅在用户明确要求安装到当前电脑的 ${label} 时执行。会在当前用户目录安装 MCP 服务、备份并更新${targets[platform]}。`,
    '在此 SKILL.md 所在目录执行 `node scripts/install.mjs`，需要 Node.js 20 或更新版本。无需管理员权限。',
    '不要读取或展示 hub.config.json、密钥或完整的客户端配置。遇到同名服务冲突时保留原配置，提示用户检查，不要强制覆盖。',
    device.autoSync ? '检查安装结果和首次同步状态。' : '此包未携带凭证，安装后提醒用户使用本设备的绑定码完成绑定。',
    `请用户重启 ${label} 并新建会话。可通过 hub_status 查看连接状态。`,
  ].join('\n');
  const launcher = [
    "import { installFromSkill } from './server.mjs';",
    'try {',
    `  await installFromSkill(${JSON.stringify({ platform, deviceId: device.id, autoSync: device.autoSync })});`,
    '} catch (err) {',
    '  console.error(err.message); process.exitCode = 1;',
    '}',
  ].join('\n');
  const cmd = [
    '@echo off', 'chcp 65001 >nul', 'where node >nul 2>&1 || (echo Node.js 20+ required & pause & exit /b 1)',
    'node "%~dp0scripts\\install.mjs"', 'set "result=%errorlevel%"', 'pause', 'exit /b %result%', '',
  ].join('\r\n');
  const shell = [
    '#!/bin/sh', 'cd "$(dirname "$0")" || exit 1', 'node scripts/install.mjs', 'result=$?',
    'if [ -t 0 ]; then printf "Press Enter to close..."; read -r answer; fi', 'exit "$result"', '',
  ].join('\n');
  const files: Zippable = {
    [`${name}/SKILL.md`]: strToU8(skillMarkdown(name, `为当前用户安装或更新 ${label} 的 Agent Hub MCP 服务，仅在用户要求执行安装时使用。`, body)),
    [`${name}/scripts/install.mjs`]: strToU8(launcher),
    [`${name}/scripts/server.mjs`]: input.serverBundle,
    [`${name}/install.cmd`]: strToU8(cmd),
    [`${name}/install.command`]: [strToU8(shell), { os: 3, attrs: 0o100755 * 65536 }],
    [`${name}/install.sh`]: [strToU8(shell), { os: 3, attrs: 0o100755 * 65536 }],
  };
  if (device.autoSync) files[`${name}/scripts/hub.config.json`] = strToU8(JSON.stringify(pluginConfigOf(input)));
  return zipSync(files, { level: 6 });
}
