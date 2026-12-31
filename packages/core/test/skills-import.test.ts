import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultSkillRoots, parseSkillMarkdown, readSkillFiles, scanSkillRoots, suggestSkillName } from '../src/skills-import.ts';

const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

describe('解析 SKILL.md', () => {
  it('拆出名称、说明和正文，其余的键忽略', () => {
    const parsed = parseSkillMarkdown('---\nname: release-checklist\ndescription: 发版前的检查清单。\nlicense: MIT\nmetadata:\n  author: someone\n---\n\n# 发版检查\n\n1. 回归\n');
    expect(parsed).toEqual({ name: 'release-checklist', description: '发版前的检查清单。', body: '# 发版检查\n\n1. 回归' });
  });

  it('支持单双引号、折行的裸文本、| 和 > 两种块写法', () => {
    expect(parseSkillMarkdown("---\nname: \"pdf\"\ndescription: 'Create and analyze PDFs. It''s quick.'\n---\nbody")).toEqual({
      name: 'pdf',
      description: "Create and analyze PDFs. It's quick.",
      body: 'body',
    });
    expect(parseSkillMarkdown('---\ndescription: first part\n  continued here\nname: x\n---\nbody').description).toBe('first part continued here');
    const folded = parseSkillMarkdown('---\ndescription: >-\n  Create, edit, and analyze PDF files.\n  Use when the user mentions a PDF.\n\n  Second paragraph.\nallowed-tools: Read\n---\nbody');
    expect(folded.description).toBe('Create, edit, and analyze PDF files. Use when the user mentions a PDF.\nSecond paragraph.');
    expect(parseSkillMarkdown('---\ndescription: |\n  line one\n  line two\n---\nbody').description).toBe('line one\nline two');
  });

  it('没有元数据、或者只有开头没有结尾时，整篇都算正文；Windows 换行也认', () => {
    expect(parseSkillMarkdown('# 标题\r\n\r\n正文')).toEqual({ name: null, description: null, body: '# 标题\n\n正文' });
    expect(parseSkillMarkdown('---\nname: broken\n\n正文里没有结尾')).toEqual({ name: null, description: null, body: '---\nname: broken\n\n正文里没有结尾' });
  });
});

describe('技能名的调整', () => {
  it('大写、下划线、点换成小写和连字符，别的字符去掉', () => {
    expect(suggestSkillName('LQF_Machine_Learning_Expert_Guide')).toBe('lqf-machine-learning-expert-guide');
    expect(suggestSkillName('dingtalk-chat')).toBe('dingtalk-chat');
    expect(suggestSkillName('--v1.0--')).toBe('v1-0');
    expect(suggestSkillName('代码规范')).toBe('skill');
    expect(suggestSkillName('___')).toBe('skill');
    expect(suggestSkillName(`a${'b'.repeat(100)}`)).toHaveLength(64);
  });
});

describe('扫描技能目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-skills-'));
  write(join(root, 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: 第一个技能\n---\n\n# Alpha\n\n正文');
  write(join(root, 'alpha', 'scripts', 'run.sh'), 'echo hi');
  write(join(root, 'alpha', 'references', 'a.md'), 'a');
  write(join(root, 'alpha', 'references', 'sub', 'b.md'), 'b');
  write(join(root, 'alpha', 'node_modules', 'dep', 'index.js'), 'x');
  write(join(root, 'alpha', '.hidden', 'file'), 'x');
  write(join(root, 'beta', 'skill.md'), '# Beta\r\n\r\n这是 Beta 的第一段说明。\r\n\r\n第二段');
  write(join(root, 'Gamma_1.0', 'SKILL.md'), `---\ndescription: ${'说明很长。'.repeat(400)}\n---\n正文`);
  write(join(root, 'hub-index', 'SKILL.md'), '---\nname: hub-index\n---\n平台自己生成的');
  write(join(root, '中文技能', 'SKILL.md'), '---\ndescription: 团队的代码规范\n---\n# 代码规范');
  write(join(root, '.hidden', 'SKILL.md'), '---\nname: hidden\n---\n隐藏目录');
  mkdirSync(join(root, 'empty'));
  write(join(root, 'big', 'SKILL.md'), `---\nname: big\n---\n${'x'.repeat(200_001)}`);
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('默认的根目录在各 agent 平台读取技能的位置', () => {
    expect(defaultSkillRoots('C:\\Users\\me')).toEqual([
      join('C:\\Users\\me', '.agents', 'skills'),
      join('C:\\Users\\me', '.zcode', 'skills'),
      join('C:\\Users\\me', '.codex', 'skills'),
      join('C:\\Users\\me', '.claude', 'skills'),
      join('C:\\Users\\me', '.dsh', 'skills'),
      join('C:\\Users\\me', '.workbuddy', 'skills'),
    ]);
  });

  it('列出带 SKILL.md 的子目录，跳过隐藏目录、hub- 开头的和没有 SKILL.md 的', () => {
    // 同一个根目录里按名称排序，和文件系统的返回顺序无关；中文名的排在英文名后面
    const found = scanSkillRoots([root]);
    expect(found.map((s) => s.dirName)).toEqual(['alpha', 'beta', 'big', 'Gamma_1.0', '中文技能']);

    const alpha = found[0]!;
    expect(alpha).toMatchObject({ name: 'alpha', suggestedName: 'alpha', description: '第一个技能', body: '# Alpha\n\n正文', root });
    // 附属文件只数数量：node_modules 和隐藏文件不算
    expect(alpha.extraFiles).toBe(3);

    // 文件名大小写不敏感；没有元数据时名称用目录名，说明取正文第一段
    expect(found[1]).toMatchObject({ dirName: 'beta', name: 'beta', suggestedName: 'beta', description: '这是 Beta 的第一段说明。', body: '# Beta\n\n这是 Beta 的第一段说明。\n\n第二段' });
    // 正文太大：能列出来，但带着原因
    expect(found[2]).toMatchObject({ name: 'big', error: 'SKILL.md 正文超过 200 KB' });
    // 名称不符合平台规则时给出调整后的名字；说明超长时截断到平台上限
    expect(found[3]).toMatchObject({ name: 'Gamma_1.0', suggestedName: 'gamma-1-0' });
    expect(found[3]!.description.length).toBeLessThanOrEqual(1024);
    expect(found[3]!.description.endsWith('…')).toBe(true);
    // 名称写不成平台允许的字符时（比如中文名），只能给一个通用的名字，界面上会提示原名
    expect(found[4]).toMatchObject({ dirName: '中文技能', name: '中文技能', suggestedName: 'skill', description: '团队的代码规范' });
  });

  it('直接指定某个技能的目录时算一个技能；不存在的目录跳过；同一个目录给两次只扫一遍', () => {
    const one = scanSkillRoots([join(root, 'alpha')]);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ dirName: 'alpha', dir: join(root, 'alpha'), root: join(root, 'alpha') });
    expect(scanSkillRoots([join(root, 'nope')])).toEqual([]);
    expect(scanSkillRoots([root, root])).toHaveLength(5);
  });

  it('附属文件报出数量和总大小', () => {
    const alpha = scanSkillRoots([join(root, 'alpha')])[0]!;
    expect(alpha.extraFiles).toBe(3);
    expect(alpha.extraBytes).toBe('echo hi'.length + 'a'.length + 'b'.length);
  });
});

describe('读取附属文件', () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-skillfiles-'));
  const binary = Buffer.from([0x89, 0x50, 0x00, 0x4e, 0xff]);
  write(join(root, 'pack', 'SKILL.md'), '---\nname: pack\n---\n正文');
  write(join(root, 'pack', 'scripts', 'run.sh'), 'echo hi\n');
  mkdirSync(join(root, 'pack', 'assets'), { recursive: true });
  writeFileSync(join(root, 'pack', 'assets', 'logo.bin'), binary);
  write(join(root, 'pack', 'node_modules', 'dep', 'index.js'), 'x');
  write(join(root, 'pack', '.env'), 'secret');
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('文本按 UTF-8、二进制按 base64；SKILL.md 自己、隐藏文件、node_modules 不算', () => {
    const result = readSkillFiles(join(root, 'pack'));
    expect(result.files.map((file) => file.path)).toEqual(['assets/logo.bin', 'scripts/run.sh']);
    expect(result.files[0]).toMatchObject({ path: 'assets/logo.bin', encoding: 'base64' });
    expect(Buffer.from(result.files[0]!.data, 'base64')).toEqual(binary);
    expect(result.files[1]).toEqual({ path: 'scripts/run.sh', encoding: 'utf8', data: 'echo hi\n' });
    expect(result.skipped).toEqual([]);
  });

  it('单个文件超限、总量超限的跳过并说明原因；按路径顺序，先遇到者优先', () => {
    const huge = join(root, 'huge');
    const size = 1.5 * 1024 * 1024;
    write(join(huge, 'SKILL.md'), '---\nname: huge\n---\n正文');
    writeFileSync(join(huge, 'a.bin'), Buffer.alloc(size, 1));
    writeFileSync(join(huge, 'b.bin'), Buffer.alloc(size, 2));
    writeFileSync(join(huge, 'c.bin'), Buffer.alloc(size, 3));
    writeFileSync(join(huge, 'd.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 4));
    const result = readSkillFiles(huge);
    expect(result.files.map((file) => file.path)).toEqual(['a.bin', 'b.bin']);
    expect(result.skipped).toEqual([
      { path: 'c.bin', reason: '附属文件总大小超过 4 MB' },
      { path: 'd.bin', reason: '单个文件超过 2 MB' },
    ]);
  });
});
