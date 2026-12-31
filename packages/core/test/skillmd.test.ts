import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { materializeSkills } from '../src/materialize.ts';
import { INDEX_SKILL_NAME, buildIndexSkill, skillsFromBundle, skillMarkdown } from '../src/skillmd.ts';
import type { SyncBundle } from '@hub/shared';

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'hub-skills-'));
}

describe('materializeSkills', () => {
  it('写入技能，再次同步时更新并清理过期目录，不碰用户自己的技能', async () => {
    const root = await tempRoot();
    const state = join(root, '.hub-state', 'materialized.json');
    await mkdir(join(root, 'user-own-skill'), { recursive: true });
    await writeFile(join(root, 'user-own-skill', 'SKILL.md'), 'mine');

    const first = await materializeSkills(root, state, [
      { dir: INDEX_SKILL_NAME, content: 'v1 index' },
      { dir: 'hub-deploy', content: 'v1 deploy' },
      { dir: 'hub-old', content: 'v1 old' },
    ]);
    expect(first.written).toEqual(['hub-index', 'hub-deploy', 'hub-old']);
    expect(first.removed).toEqual([]);
    expect(await readFile(join(root, 'hub-deploy', 'SKILL.md'), 'utf8')).toBe('v1 deploy');

    const second = await materializeSkills(root, state, [
      { dir: INDEX_SKILL_NAME, content: 'v2 index' },
      { dir: 'hub-deploy', content: 'v2 deploy' },
    ]);
    expect(second.removed).toEqual(['hub-old']);
    expect(await readFile(join(root, 'hub-deploy', 'SKILL.md'), 'utf8')).toBe('v2 deploy');
    expect(await readFile(join(root, 'hub-index', 'SKILL.md'), 'utf8')).toBe('v2 index');
    expect((await readdir(root)).sort()).toEqual(['.hub-state', 'hub-deploy', 'hub-index', 'user-own-skill']);
    expect(await readFile(join(root, 'user-own-skill', 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it('清空列表时删掉所有自己写过的目录', async () => {
    const root = await tempRoot();
    const state = join(root, '.hub-state', 'materialized.json');
    await materializeSkills(root, state, [{ dir: 'hub-a', content: 'a' }]);
    const result = await materializeSkills(root, state, []);
    expect(result.removed).toEqual(['hub-a']);
    expect((await readdir(root)).sort()).toEqual(['.hub-state']);
  });

  it('拒绝不带 hub- 前缀、含路径或重复的目录名', async () => {
    const root = await tempRoot();
    const state = join(root, 'state.json');
    await expect(materializeSkills(root, state, [{ dir: 'user-skill', content: 'x' }])).rejects.toThrow(/不安全/);
    await expect(materializeSkills(root, state, [{ dir: 'hub-../x', content: 'x' }])).rejects.toThrow(/不安全/);
    await expect(materializeSkills(root, state, [{ dir: 'hub-a', content: '1' }, { dir: 'hub-a', content: '2' }])).rejects.toThrow(/重复/);
  });
});

describe('skill markdown', () => {
  it('frontmatter 里的描述会被安全转义', () => {
    const md = skillMarkdown('hub-x', 'line one\nline two: with "quotes" and | pipes', 'body');
    expect(md.startsWith('---\nname: hub-x\ndescription: "line one\\nline two: with \\"quotes\\" and | pipes"\n---\n\nbody\n')).toBe(true);
  });

  it('能力目录列出主机、连接、技能与知识', () => {
    const md = buildIndexSkill({
      version: 3,
      syncedAt: Date.UTC(2026, 0, 2, 3, 4),
      platform: 'zcode',
      sshHosts: [{ alias: 'build', host: '10.0.0.1', port: 22, user: 'deploy', env: '办公网', tags: [], description: '构建|机' }],
      dbConnections: [{ name: 'orders', engine: 'mysql', database: 'orders', readOnly: true, notes: '订单库' }],
      skills: [{ name: 'deploy', description: '发布流程', dir: 'hub-deploy' }],
      knowledge: [],
    });
    expect(md).toContain('name: hub-index');
    expect(md).toContain('| build | 10.0.0.1:22 | deploy | 办公网 | 构建\\|机 |');
    expect(md).toContain('| orders | mysql | orders | 只读 | 订单库 |');
    expect(md).toContain('| hub-deploy | deploy | 发布流程 |');
    expect(md).toContain('版本 3');
    expect(md).toContain('`hub_sync`');
  });

  it('由同步包生成目录 + 技能 + 知识，停用的不落盘', () => {
    const bundle: SyncBundle = {
      v: 1,
      serverTime: 1,
      sshHosts: [],
      dbConnections: [],
      skills: [
        {
          id: 's1',
          name: 'deploy',
          description: 'd',
          body: '# Deploy',
          enabled: true,
          createdAt: 0,
          updatedAt: 0,
          // 附属文件：文本和二进制各一个
          files: [
            { path: 'scripts/run.sh', encoding: 'utf8', data: 'echo ok\n' },
            { path: 'assets/logo.png', encoding: 'base64', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') },
          ],
        },
        { id: 's2', name: 'off', description: 'd', body: 'x', enabled: false, createdAt: 0, updatedAt: 0, files: [] },
      ],
      knowledge: [
        { id: 'k1', name: 'hosts', description: 'h', format: 'yaml', content: 'a: 1', enabled: true, createdAt: 0, updatedAt: 0 },
        { id: 'k2', name: 'md', description: 'm', format: 'markdown', content: '# Title\n\ntext', enabled: true, createdAt: 0, updatedAt: 0 },
      ],
      schemas: {},
    };
    const items = skillsFromBundle(bundle);
    expect(items.map((i) => i.dir)).toEqual(['hub-index', 'hub-deploy', 'hub-ref-hosts', 'hub-ref-md']);
    expect(items[1]!.content).toContain('# Deploy');
    expect(items[2]!.content).toContain('```yaml\na: 1\n```');
    expect(items[3]!.content).toContain('# Title');
    expect(items[2]!.content).toContain('description: "资料：h"');
    // 附属文件跟着技能走：文本按 UTF-8、二进制按 base64 还原成字节
    expect(items[1]!.files).toHaveLength(2);
    expect(items[1]!.files![0]).toMatchObject({ path: 'scripts/run.sh' });
    expect(Buffer.from(items[1]!.files![0]!.data).toString('utf8')).toBe('echo ok\n');
    expect(Array.from(items[1]!.files![1]!.data)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // 没有附属文件的技能不带 files
    expect(items[2]!.files).toBeUndefined();
  });
});
