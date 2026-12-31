import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { mergeClientConfig } from '../src/install.ts';

const home = mkdtempSync(join(tmpdir(), 'hub-installer-'));
const dir = join(home, "张 三 O'Brien", 'agent-hub');
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('安装 Skill 合并配置', () => {
  it.each([
    ['zcode', '{"mcp":{"servers":{"keep":{"command":"keep"}}},"other":1}'],
    ['workbuddy', '{"mcpServers":{"keep":{"command":"keep"}},"other":1}'],
    ['codex', '# keep\n[mcp_servers.other]\ncommand = "keep"'],
    ['dsh', '# keep\n- id: keep\n  name: demo'],
  ] as const)('%s 保留原有服务，重复运行不增加条目，其他设备不能覆盖', (platform, before) => {
    const next = mergeClientConfig(platform, before, dir, home);
    expect(next).toContain('keep');
    expect(next).toContain('server.mjs');
    expect(mergeClientConfig(platform, next, dir, home)).toBe(next);
    expect(() => mergeClientConfig(platform, next, join(home, 'other-device'), home)).toThrow(/同名/);
  });

  it('WorkBuddy 按 mcpServers 合并，保留用户原有设置', () => {
    const before = { mcpServers: { keep: { command: 'keep', disabled: true } }, custom: 123 };
    const config = JSON.parse(mergeClientConfig('workbuddy', JSON.stringify(before), dir, home));
    expect(config).toEqual({ ...before, mcpServers: { ...before.mcpServers, 'agent-hub': {
      type: 'stdio', command: process.execPath, args: [join(dir, 'dist', 'server.mjs')], env: { HUB_PLATFORM: 'workbuddy' },
    } } });
  });

  it.each(['zcode', 'codex', 'dsh', 'workbuddy'] as const)('%s 解析失败不输出原配置内容', (platform) => {
    expect(() => mergeClientConfig(platform, '[broken-private-value', dir, home)).toThrow(/^无法解析客户端配置，请先检查配置文件格式。$/);
  });
});
