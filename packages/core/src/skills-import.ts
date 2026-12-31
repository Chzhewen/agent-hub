/**
 * 从本机的技能目录导入技能。
 * 各 agent 平台都会从几个固定目录读取技能（见 defaultSkillRoots），这里扫描这些目录或用户指定的目录，
 * 把每个带 SKILL.md 的子目录解析成名称、说明和正文，目录里的脚本、参考资料等附属文件一并带上（有大小上限）。
 * 只读文件，不执行任何东西。
 */
import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { SKILL_FILE_MAX_BYTES, SKILL_FILES_MAX_BYTES, SKILL_FILES_MAX_COUNT, type SkillFile } from '@hub/shared';
import { SKILL_BODY_MAX, parseSkillMarkdown, suggestSkillName, firstParagraph, clampDescription, type ParsedSkillMarkdown } from '@hub/shared/skill-files';
export { SKILL_BODY_MAX, parseSkillMarkdown, suggestSkillName, type ParsedSkillMarkdown };
import { safeSkillFilePath } from './materialize.ts';

/** 数附属文件时最多走这么多层目录项，防止误扫到巨大的目录树。 */
const COUNT_LIMIT = 5000;
const SKIP_DIRS = new Set(['node_modules', '.git']);

const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface ScannedSkill {
  /** 技能目录的绝对路径。 */
  dir: string;
  /** 目录名，通常就是原技能名。 */
  dirName: string;
  /** SKILL.md 里写的名称；没写就是目录名。 */
  name: string;
  /** 符合平台命名规则的名称，和 name 不同时导入后会用它。 */
  suggestedName: string;
  description: string;
  /** SKILL.md 的正文（不含开头的那段元数据）。 */
  body: string;
  /** 所属根目录的绝对路径。 */
  root: string;
  /** SKILL.md 之外的文件数（脚本、参考资料等）。 */
  extraFiles: number;
  /** 这些附属文件的总大小（字节）。 */
  extraBytes: number;
  /** 读不出来的时候的原因；有值时不能导入。 */
  error?: string;
}

export interface SkillFilesResult {
  files: SkillFile[];
  /** 没有带上的附属文件：相对路径和原因。 */
  skipped: Array<{ path: string; reason: string }>;
}

/** 各 agent 平台在本机读取技能的目录，按优先级排列。 */
export function defaultSkillRoots(home: string): string[] {
  return ['.agents/skills', '.zcode/skills', '.codex/skills', '.claude/skills', '.dsh/skills', '.workbuddy/skills'].map((rel) => join(home, rel));
}

function skillFileIn(dir: string): string | null {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const name = entries.find((entry) => entry.toLowerCase() === 'skill.md');
  return name ? join(dir, name) : null;
}

/** 列出目录下 SKILL.md 之外的文件，返回相对路径（用 / 分隔）。隐藏文件、node_modules、.git 不算。 */
function listFiles(dir: string, skip: string, budget: { left: number }, rel: string[] = [], out: string[] = []): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (budget.left <= 0) break;
    budget.left--;
    const full = join(dir, entry.name);
    if (full === skip || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) listFiles(full, skip, budget, [...rel, entry.name], out);
    else if (entry.isFile()) out.push([...rel, entry.name].join('/'));
  }
  return out;
}

const megabytes = (bytes: number) => `${bytes / 1024 / 1024} MB`;

/** 文本按 UTF-8 存，含 NUL 或不是合法 UTF-8 的按 base64 存。 */
function toSkillFile(path: string, buffer: Buffer): SkillFile {
  if (!buffer.includes(0)) {
    try {
      return { path, encoding: 'utf8', data: textDecoder.decode(buffer) };
    } catch {
      // 不是合法的 UTF-8，按二进制处理
    }
  }
  return { path, encoding: 'base64', data: buffer.toString('base64') };
}

/**
 * 读取一个技能目录的附属文件。单个文件、总大小、个数都有上限，超出的和名字不安全的跳过并说明原因，
 * 不让一个大文件拖垮整个技能。按路径排序，先遇到者优先。
 */
export function readSkillFiles(skillDir: string): SkillFilesResult {
  const result: SkillFilesResult = { files: [], skipped: [] };
  const skillFile = skillFileIn(skillDir);
  if (!skillFile) return result;
  const relatives = listFiles(skillDir, skillFile, { left: COUNT_LIMIT }).sort();
  let total = 0;
  for (const path of relatives) {
    if (result.files.length >= SKILL_FILES_MAX_COUNT) {
      result.skipped.push({ path, reason: `附属文件最多带 ${SKILL_FILES_MAX_COUNT} 个` });
      continue;
    }
    if (!safeSkillFilePath(path)) {
      result.skipped.push({ path, reason: '文件名或路径不能安全地写到技能目录' });
      continue;
    }
    let buffer: Buffer;
    try {
      buffer = readFileSync(join(skillDir, ...path.split('/')));
    } catch {
      result.skipped.push({ path, reason: '读不出来' });
      continue;
    }
    if (buffer.length > SKILL_FILE_MAX_BYTES) {
      result.skipped.push({ path, reason: `单个文件超过 ${megabytes(SKILL_FILE_MAX_BYTES)}` });
      continue;
    }
    if (total + buffer.length > SKILL_FILES_MAX_BYTES) {
      result.skipped.push({ path, reason: `附属文件总大小超过 ${megabytes(SKILL_FILES_MAX_BYTES)}` });
      continue;
    }
    total += buffer.length;
    result.files.push(toSkillFile(path, buffer));
  }
  return result;
}

function inspect(dir: string, root: string): ScannedSkill | null {
  const file = skillFileIn(dir);
  if (!file) return null;
  const dirName = basename(dir);
  let parsed: ParsedSkillMarkdown | null = null;
  let error: string | undefined;
  try {
    if (statSync(file).size > SKILL_BODY_MAX * 2) throw new Error('too large');
    parsed = parseSkillMarkdown(readFileSync(file, 'utf8'));
  } catch {
    error = `SKILL.md 太大或读不出来（上限 ${SKILL_BODY_MAX / 1000} KB）`;
  }
  const body = parsed?.body ?? '';
  if (!error && body.length > SKILL_BODY_MAX) error = `SKILL.md 正文超过 ${SKILL_BODY_MAX / 1000} KB`;
  if (!error && body === '') error = 'SKILL.md 没有正文';
  const name = (parsed?.name ?? '').trim() || dirName;
  if (name.startsWith('install-agent-hub-') || dirName.startsWith('install-agent-hub-')) return null;
  const relatives = listFiles(dir, file, { left: COUNT_LIMIT });
  let extraBytes = 0;
  for (const rel of relatives) {
    try {
      extraBytes += statSync(join(dir, ...rel.split('/'))).size;
    } catch {
      // 统计大小而已，读不到就不算
    }
  }
  return {
    dir,
    dirName,
    name,
    suggestedName: suggestSkillName(name),
    description: clampDescription(parsed?.description) || firstParagraph(body),
    body,
    root,
    extraFiles: relatives.length,
    extraBytes,
    error,
  };
}

/**
 * 扫描若干根目录：每个子目录里有 SKILL.md 就算一个技能；根目录本身带 SKILL.md 时也算一个（用户直接指定某个技能的目录）。
 * 跳过隐藏目录、node_modules 和本平台自己落盘的 hub- 开头的目录，免得把自己生成的内容又导回来。
 * 目录不存在时静默跳过。
 */
export function scanSkillRoots(roots: string[]): ScannedSkill[] {
  const out: ScannedSkill[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const dir = resolve(root);
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const self = inspect(dir, dir);
    if (self) out.push(self);
    const children: ScannedSkill[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('hub-') || SKIP_DIRS.has(entry.name)) continue;
      const found = inspect(join(dir, entry.name), dir);
      if (found) children.push(found);
    }
    // 目录项的顺序跟着文件系统走，这里固定按名称排，界面上前后一致。
    // 不用 localeCompare：它跟着系统语言变，中文系统上会把中文名排在最前面
    children.sort((a, b) => compareNames(a.dirName, b.dirName));
    out.push(...children);
  }
  return out;
}

/** 不分大小写按字符排：英文名在前，中文名按字符跟在后面。 */
function compareNames(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  return left < right ? -1 : left > right ? 1 : 0;
}
