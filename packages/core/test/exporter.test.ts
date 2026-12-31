import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { PluginConfig } from '@hub/shared';
import { PLUGIN_NAME } from '../src/skillmd.ts';
import { zipInstallSkill } from '../src/install-skill.ts';
import {
  BIND_CODE_PREFIX,
  MARKETPLACE_NAME,
  buildMarketplace,
  buildPluginFiles,
  decodeBindCode,
  encodeBindCode,
  installConfig,
  pluginConfigOf,
  zipMarketplace,
  zipPlugin,
  type ExportInput,
} from '../src/exporter.ts';

const bundle = new TextEncoder().encode('// bundled server\n');

function input(platform: ExportInput['platform'], over: Partial<ExportInput> = {}): ExportInput {
  return {
    platform,
    device: { id: 'dev-1234', name: '我的 ZCode', intervalSec: 300, autoSync: true },
    endpoint: 'http://127.0.0.1:8787/',
    syncKey: 'k'.repeat(43),
    serverBundle: bundle,
    ...over,
  };
}

describe('导出器', () => {
  it.each(['zcode', 'codex', 'dsh', 'workbuddy'] as const)('%s 安装 Skill 按同步模式隔离凭证', (platform) => {
    const spec = input(platform);
    const root = 'install-agent-hub-' + platform;
    for (const autoSync of [true, false]) {
      const entries = unzipSync(zipInstallSkill({ ...spec, device: { ...spec.device, autoSync } }));
      const included = Object.entries(entries).filter(([, bytes]) => strFromU8(bytes).includes(spec.syncKey));
      expect(included.map(([name]) => name)).toEqual(autoSync ? [root + '/scripts/hub.config.json'] : []);
      expect(strFromU8(entries[root + '/SKILL.md']!)).toContain('name: ' + root);
      expect(strFromU8(entries[root + '/scripts/install.mjs']!)).toContain(JSON.stringify(platform));
      expect(entries[root + '/scripts/server.mjs']).toEqual(bundle);
      for (const ext of ['cmd', 'command', 'sh']) expect(entries[root + '/install.' + ext]).toBeDefined();
    }
  });

  it('配置文件写成插件运行需要的形态，去掉地址末尾斜杠', () => {
    const config = pluginConfigOf(input('zcode'));
    expect(config).toEqual({
      version: 1,
      endpoint: 'http://127.0.0.1:8787',
      deviceId: 'dev-1234',
      syncKey: 'k'.repeat(43),
      platform: 'zcode',
      intervalSec: 300,
      autoSync: true,
      deviceName: '我的 ZCode',
    } satisfies PluginConfig);
  });

  it('ZCode：清单指向 .mcp.json，server 用插件根目录占位符启动', () => {
    const files = buildPluginFiles(input('zcode'));
    const paths = files.map((f) => f.path);
    expect(paths).toEqual(['dist/server.mjs', 'hub.config.json', 'skills/agent-hub/SKILL.md', 'README.md', '.zcode-plugin/plugin.json', '.mcp.json']);
    const manifest = JSON.parse(files.find((f) => f.path === '.zcode-plugin/plugin.json')!.data as string);
    expect(manifest).toMatchObject({ name: PLUGIN_NAME, skills: './skills', mcpServers: './.mcp.json' });
    expect('homepage' in manifest).toBe(false);
    const mcp = JSON.parse(files.find((f) => f.path === '.mcp.json')!.data as string);
    // 插件靠环境变量 HUB_PLATFORM 知道自己跑在哪个平台上（决定技能落到哪个目录）
    expect(mcp).toEqual({
      mcpServers: { 'agent-hub': { type: 'stdio', command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/dist/server.mjs'], env: { HUB_PLATFORM: 'zcode' } } },
    });
    const skill = files.find((f) => f.path === 'skills/agent-hub/SKILL.md')!.data as string;
    expect(skill).toContain('name: agent-hub');
    expect(skill).toContain('hub_sync');
    // 插件市场校验不允许出现 TODO / FIXME 字样
    for (const file of files.filter((f) => typeof f.data === 'string')) expect(file.data as string).not.toMatch(/TODO|FIXME/);
  });

  it('Codex：清单在 .codex-plugin 下，环境变量标明平台', () => {
    const files = buildPluginFiles(input('codex'));
    expect(files.some((f) => f.path === '.codex-plugin/plugin.json')).toBe(true);
    expect(files.some((f) => f.path === '.zcode-plugin/plugin.json')).toBe(false);
    const manifest = JSON.parse(files.find((f) => f.path === '.codex-plugin/plugin.json')!.data as string);
    expect(manifest).toMatchObject({ skills: './skills/', mcpServers: './.mcp.json' });
    const mcp = JSON.parse(files.find((f) => f.path === '.mcp.json')!.data as string);
    expect(mcp.mcpServers['agent-hub'].env).toEqual({ HUB_PLATFORM: 'codex' });
  });

  it('DSH：给出官方 MCP 客户端的 patch 片段，可用绝对安装路径', () => {
    const files = buildPluginFiles(input('dsh', { installDir: 'C:\\hub\\dsh\\agent-hub' }));
    const patch = files.find((f) => f.path === 'cordis.patch.yml')!.data as string;
    expect(patch).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(patch).toContain('transport: stdio');
    expect(patch).toContain('C:/hub/dsh/agent-hub/dist/server.mjs');
    expect(patch).toContain('HUB_PLATFORM: dsh');
    // DSH 客户端默认 60 秒就掐断工具调用，ssh_exec 最长可等 15 分钟
    expect(patch).toContain('toolCallTimeoutMs: 900000');
    // 安装路径里有单引号时要写成两个，避免破坏 YAML
    const quoted = buildPluginFiles(input('dsh', { installDir: "C:\\o'brien\\agent-hub" })).find((f) => f.path === 'cordis.patch.yml')!.data as string;
    expect(quoted).toContain(`'C:/o''brien/agent-hub/dist/server.mjs'`);
  });

  it('各平台的包里都没有凭证之外的秘密字段，只有同步凭证', () => {
    for (const platform of ['zcode', 'codex', 'dsh', 'workbuddy'] as const) {
      const text = buildPluginFiles(input(platform))
        .filter((f) => typeof f.data === 'string')
        .map((f) => f.data)
        .join('\n');
      expect(text).toContain('k'.repeat(43));
      expect(text.toLowerCase()).not.toContain('password');
    }
  });

  it('市场清单按平台区分，DSH 没有清单', () => {
    const zcode = buildMarketplace('zcode') as { name: string; plugins: Array<Record<string, unknown>> };
    expect(zcode.name).toMatch(/^[a-z0-9][a-z0-9._-]{0,127}$/);
    expect(zcode.plugins[0]).toMatchObject({ name: PLUGIN_NAME, source: './agent-hub' });
    // 只保留 ZCode 会读取的字段：它不认识的字段会被静默忽略，留着只会让人误会生效了
    expect(Object.keys(zcode.plugins[0]!).sort()).toEqual(
      ['category', 'description', 'displayName', 'name', 'source', 'version'].sort(),
    );
    const codex = buildMarketplace('codex') as { plugins: Array<{ source: Record<string, string> }> };
    expect(codex.plugins[0]!.source).toEqual({ source: 'local', path: './agent-hub' });
    expect(buildMarketplace('dsh')).toBeNull();
    expect(buildMarketplace('workbuddy')).toBeNull();
  });

  it('zip 顶层是 agent-hub/，内容能原样解出', () => {
    const zipped = zipPlugin(input('zcode'));
    const entries = unzipSync(zipped);
    const names = Object.keys(entries).sort();
    expect(names[0]).toBe('agent-hub/.mcp.json');
    expect(names.every((n) => n.startsWith('agent-hub/'))).toBe(true);
    expect(strFromU8(entries['agent-hub/dist/server.mjs']!)).toBe('// bundled server\n');
    const config = JSON.parse(strFromU8(entries['agent-hub/hub.config.json']!));
    expect(config.deviceId).toBe('dev-1234');
  });

  it('市场包解压出来就是一个插件市场：根目录有 marketplace.json 和 agent-hub/；DSH 没有清单', () => {
    const entries = unzipSync(zipMarketplace(input('zcode')));
    const manifest = JSON.parse(strFromU8(entries['marketplace.json']!));
    expect(manifest.name).toBe(MARKETPLACE_NAME);
    // 清单里的来源指向同级的 agent-hub/，和解压出来的结构对得上
    expect(manifest.plugins[0].source).toBe('./agent-hub');
    expect(strFromU8(entries['agent-hub/dist/server.mjs']!)).toBe('// bundled server\n');
    expect(Object.keys(entries).filter((n) => !n.startsWith('agent-hub/'))).toEqual(['marketplace.json']);
    expect(Object.keys(unzipSync(zipMarketplace(input('dsh')))).every((n) => n.startsWith('agent-hub/'))).toBe(true);
  });

  it.each([
    [String.raw`C:\Users\张 三\My Apps\agent-hub`, 'C:/Users/张 三/My Apps/agent-hub'],
    [String.raw`\\host\share\agent-hub`, '//host/share/agent-hub'],
    ["/Users/O'Brien/Applications/agent-hub", "/Users/O'Brien/Applications/agent-hub"],
    ['/home/用户/插件 "2"/agent-hub', '/home/用户/插件 "2"/agent-hub'],
  ])('用客户端路径生成可复制的配置 %s', (dir, expected) => {
    const entry = expected + '/dist/server.mjs';
    expect(JSON.parse(installConfig('workbuddy', dir))).toEqual({
      mcpServers: { 'agent-hub': { type: 'stdio', command: 'node', args: [entry], env: { HUB_PLATFORM: 'workbuddy' } } },
    });
    expect(installConfig('codex', dir)).toContain(`args = [${JSON.stringify(entry)}]`);
    expect(installConfig('dsh', dir)).toContain(`- '${entry.replace(/'/g, "''")}'`);
  });

  it('下载包使用设备市场名和相对路径，DSH 不携带服务器目录', () => {
    const options = { installDir: '/var/lib/agent-hub/private', marketplaceName: 'agent-hub-a1234567' };
    for (const platform of ['codex', 'zcode', 'dsh', 'workbuddy'] as const) {
      const files = unzipSync(zipMarketplace(input(platform, options)));
      for (const data of Object.values(files)) expect(strFromU8(data)).not.toContain(options.installDir);
      if (platform === 'workbuddy') {
        expect(JSON.parse(strFromU8(files['agent-hub/installation.json']!))).toEqual({ platform, deviceId: 'dev-1234' });
        expect(files['marketplace.json']).toBeUndefined();
        expect(files['agent-hub/cordis.patch.yml']).toBeUndefined();
      } else if (platform === 'dsh') {
        expect(strFromU8(files['agent-hub/cordis.patch.yml']!)).toContain('%PLUGIN_DIR%/dist/server.mjs');
      } else {
        const manifest = JSON.parse(strFromU8(files['marketplace.json']!));
        expect(manifest.name).toBe(options.marketplaceName);
        expect(JSON.stringify(manifest.plugins[0].source)).toContain('./agent-hub');
      }
    }
  });

  it('绑定码可往返，格式不对时给出可读错误', () => {
    const code = encodeBindCode({ e: 'http://127.0.0.1:8787', d: 'dev-1234', k: 'abc' });
    expect(code.startsWith(BIND_CODE_PREFIX)).toBe(true);
    expect(decodeBindCode(code)).toEqual({ v: 1, e: 'http://127.0.0.1:8787', d: 'dev-1234', k: 'abc' });
    expect(decodeBindCode(`  ${code}\n`)).toEqual({ v: 1, e: 'http://127.0.0.1:8787', d: 'dev-1234', k: 'abc' });
    expect(() => decodeBindCode('not-a-code')).toThrow(/格式不正确/);
    expect(() => decodeBindCode('hub1.aGVsbG8')).toThrow(/格式不正确|不完整/);
  });
});
