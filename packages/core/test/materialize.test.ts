import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { materializeSkills, safeSkillFilePath } from '../src/materialize.ts';

const work = mkdtempSync(join(tmpdir(), 'hub-materialize-'));
const skillsRoot = join(work, 'skills');
const statePath = join(work, 'state', 'materialized.json');
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe('附属文件路径的安全检查', () => {
  it('目录内的相对路径通过，统一成 / 分隔', () => {
    expect(safeSkillFilePath('scripts/run.sh')).toBe('scripts/run.sh');
    expect(safeSkillFilePath('references\\sub\\a.md')).toBe('references/sub/a.md');
    expect(safeSkillFilePath('nested/SKILL.md')).toBe('nested/SKILL.md');
  });

  it('绝对路径、跳出目录的、覆盖 SKILL.md 的、带 Windows 不支持字符的都拒绝', () => {
    for (const bad of ['/etc/passwd', 'C:/x.txt', '../escape.txt', 'a/../../b.txt', './a', 'a//b', 'SKILL.md', 'skill.md', 'a:b.txt', 'a?.txt', '', 'a\u0000b']) {
      expect(safeSkillFilePath(bad), bad).toBeNull();
    }
  });
});

describe('技能落盘', () => {
  it('写 SKILL.md 和附属文件；不安全的路径不写并记下来', async () => {
    const result = await materializeSkills(skillsRoot, statePath, [
      {
        dir: 'hub-deploy',
        content: '---\nname: hub-deploy\n---\n\n# v1',
        files: [
          { path: 'scripts/run.sh', data: Buffer.from('echo ok\n') },
          { path: 'assets\\logo.bin', data: Uint8Array.from([0x89, 0x50]) },
          { path: '../escape.txt', data: Buffer.from('nope') },
          { path: 'SKILL.md', data: Buffer.from('overwrite') },
        ],
      },
      { dir: 'hub-plain', content: '---\nname: hub-plain\n---\n\nplain' },
    ]);
    const dir = join(skillsRoot, 'hub-deploy');
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe('---\nname: hub-deploy\n---\n\n# v1');
    expect(readFileSync(join(dir, 'scripts', 'run.sh'), 'utf8')).toBe('echo ok\n');
    expect([...readFileSync(join(dir, 'assets', 'logo.bin'))]).toEqual([0x89, 0x50]);
    expect(existsSync(join(work, 'escape.txt'))).toBe(false);
    expect(result.written).toEqual(['hub-deploy', 'hub-plain']);
    expect(result.errors).toHaveLength(2);
    expect(existsSync(join(skillsRoot, 'hub-plain', 'SKILL.md'))).toBe(true);
  });

  it('再次落盘时整目录重建：上次写过、这次没有的目录和文件都会清掉', async () => {
    await materializeSkills(skillsRoot, statePath, [
      { dir: 'hub-deploy', content: '---\nname: hub-deploy\n---\n\n# v2', files: [{ path: 'notes.md', data: Buffer.from('new') }] },
    ]);
    const dir = join(skillsRoot, 'hub-deploy');
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('# v2');
    // 上次的 scripts/ 没有了，这次没有的 hub-plain 目录也被删掉
    expect(readdirSync(dir).sort()).toEqual(['SKILL.md', 'notes.md']);
    expect(existsSync(join(skillsRoot, 'hub-plain'))).toBe(false);
  });

  it('拒绝不安全的技能目录名和重复的目录名', async () => {
    await expect(materializeSkills(skillsRoot, statePath, [{ dir: '../evil', content: 'x' }])).rejects.toThrow('不安全');
    await expect(materializeSkills(skillsRoot, statePath, [{ dir: 'hub-a', content: 'x' }, { dir: 'hub-a', content: 'y' }])).rejects.toThrow('重复');
    expect(existsSync(join(work, 'evil'))).toBe(false);
  });
});
