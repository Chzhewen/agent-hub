/** 和 shared 里技能的长度限制保持一致。 */
export const SKILL_BODY_MAX = 200_000;
const SKILL_DESCRIPTION_MAX = 1024;
/** 平台的技能名只能用小写字母、数字和连字符：别的写法（大写、下划线、点）换成连字符，其余字符去掉。 */
export function suggestSkillName(original: string): string {
  const name = original
    .trim()
    .toLowerCase()
    .replace(/[_\s.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  return name.slice(0, 64).replace(/-+$/, '') || 'skill';
}

export interface ParsedSkillMarkdown {
  name: string | null;
  description: string | null;
  body: string;
}

/** 拆开 SKILL.md：开头的元数据（name、description）和正文。没有元数据时整篇都是正文。 */
export function parseSkillMarkdown(text: string): ParsedSkillMarkdown {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const end = lines.findIndex((line, index) => index > 0 && /^---\s*$/.test(line));
  if (lines[0]?.trim() !== '---' || end < 0) return { name: null, description: null, body: normalized.trim() };
  const meta = parseFrontmatter(lines.slice(1, end));
  return { name: meta.name ?? null, description: meta.description ?? null, body: lines.slice(end + 1).join('\n').trim() };
}

/**
 * 只取 name 和 description 两个键，够用就行，不引入 YAML 库。
 * 支持：裸文本（可以折行）、单双引号、| 和 > 两种块写法。
 */
function parseFrontmatter(lines: string[]): { name?: string; description?: string } {
  const out: { name?: string; description?: string } = {};
  const indentOf = (line: string) => line.length - line.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    const match = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(lines[i] ?? '');
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    if (key !== 'name' && key !== 'description') continue;
    const value = match[2] ?? '';
    const block = /^([>|])[+-]?\s*$/.exec(value);
    if (!block) {
      // 裸文本可以折行：后面缩进着的行都算同一段，直到遇到下一个键
      let text = unquote(value);
      let next = i + 1;
      while (next < lines.length) {
        const line = lines[next] ?? '';
        if (line.trim() === '' || indentOf(line) === 0 || /^\s*[A-Za-z_][\w-]*\s*:/.test(line)) break;
        text += ` ${line.trim()}`;
        next++;
      }
      out[key] = text.trim();
      i = next - 1;
      continue;
    }
    // 块写法：取下面所有缩进着的行，按第一行内容的缩进去掉前导空格
    const content: string[] = [];
    let next = i + 1;
    while (next < lines.length) {
      const line = lines[next] ?? '';
      if (line.trim() === '') {
        content.push('');
        next++;
        continue;
      }
      if (indentOf(line) === 0) break;
      content.push(line);
      next++;
    }
    const indents = content.filter((l) => l.trim() !== '').map(indentOf);
    const base = indents.length ? Math.min(...indents) : 0;
    const stripped = content.map((l) => (l.trim() === '' ? '' : l.slice(base)));
    const folded = block[1] === '>';
    let text = '';
    for (const [index, line] of stripped.entries()) {
      if (index === 0) {
        text = line;
        continue;
      }
      if (line === '') {
        if (!text.endsWith('\n')) text += '\n';
      } else if (folded && !text.endsWith('\n')) text += ` ${line}`;
      else text += `${text.endsWith('\n') ? '' : '\n'}${line}`;
    }
    out[key] = text.trim();
    i = next - 1;
  }
  return out;
}

function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  // 行尾注释不是 YAML 的一部分（引号外才算是），这里不处理，保持原样
  return text;
}

export function firstParagraph(body: string): string {
  for (const line of body.split('\n')) {
    const text = line.trim();
    if (text === '' || text.startsWith('#') || text.startsWith('```') || text.startsWith('---') || text.startsWith('|')) continue;
    return text.length > 200 ? `${text.slice(0, 199)}…` : text;
  }
  return '（导入的技能，SKILL.md 里没有写说明）';
}

/** 说明在平台上是一句话：换行并成空格，超长时截断。 */
export function clampDescription(text: string | null | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > SKILL_DESCRIPTION_MAX - 1 ? `${flat.slice(0, SKILL_DESCRIPTION_MAX - 1)}…` : flat;
}

/** Windows 文件名里不能出现的字符和控制字符；别的平台上也一并拒绝，免得同步过去以后写不出来。 */
const UNSAFE_CHARS = /[<>:"|?*\u0000-\u001f]/;

/**
 * 附属文件的路径能不能安全地写到技能目录下：必须是目录内的相对路径，
 * 不能是绝对路径、不能跳出目录、不能覆盖生成的 SKILL.md。合法时返回统一用 / 分隔的路径。
 */
export function safeSkillFilePath(path: string): string | null {
  const normalized = path.replace(/\\/g, '/');
  if (normalized.length === 0 || normalized.length > 500 || UNSAFE_CHARS.test(normalized)) return null;
  if (normalized.startsWith('/')) return null;
  const parts = normalized.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  if (parts.length === 1 && parts[0]!.toLowerCase() === 'skill.md') return null;
  return parts.join('/');
}
