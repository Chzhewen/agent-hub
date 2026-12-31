/**
 * 生成给 agent 看的 SKILL.md 文本，以及由同步数据生成的"能力目录"技能。
 * 导出器和插件的落盘逻辑共用这里，保证三端看到的写法一致。
 */
import { ENGINE_LABELS, type SkillFile, type SyncBundle } from '@hub/shared';
import type { MaterializedFile, MaterializeItem } from './materialize.ts';

export const INDEX_SKILL_NAME = 'hub-index';
export const SKILL_PREFIX = 'hub-';
export const KNOWLEDGE_PREFIX = 'hub-ref-';

/** JSON 字符串是合法的 YAML 双引号标量，省去自己处理转义。 */
export function yamlString(text: string): string {
  return JSON.stringify(text.trim());
}

export function skillMarkdown(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${yamlString(description)}\n---\n\n${body.trim()}\n`;
}

/** 落盘目录名统一带 hub- 前缀，既不会和用户自己的技能重名，也让清理有明确边界。 */
export function skillDirName(kind: 'skill' | 'knowledge', name: string): string {
  const raw = `${kind === 'skill' ? SKILL_PREFIX : KNOWLEDGE_PREFIX}${name}`;
  return raw.length > 64 ? raw.slice(0, 64) : raw;
}

export const INDEX_SKILL_DESCRIPTION =
  '用户在 Agent Hub 平台上维护的通用能力目录：SSH 主机、数据库连接（MySQL / Doris / PostgreSQL）、技能与知识。当任务涉及登录或操作服务器、查询数据库、需要用户沉淀的工作资料与做法时使用。';

export const PLUGIN_NAME = 'agent-hub';
/** 插件自带的引导技能：随插件包分发，告诉模型有哪些工具、怎么用。 */
export const GUIDE_SKILL_NAME = PLUGIN_NAME;
/** 引导技能落盘到用户技能目录时用的目录名（DSH 这种没有插件技能目录的平台用）。 */
export const GUIDE_SKILL_DIR = 'hub-guide';

export const GUIDE_SKILL_DESCRIPTION =
  '通过 Agent Hub 使用用户统一维护的能力：SSH 主机、数据库连接（MySQL / Doris / PostgreSQL）、技能与知识。当用户提到登录或操作某台服务器、在某个库上查数据，或者需要用户沉淀的资料与做法时使用。';

export function guideSkillMarkdown(name: string = GUIDE_SKILL_NAME): string {
  const body = [
    '# Agent Hub',
    '',
    '这个插件把用户在 Agent Hub 平台上维护的能力带给你。对话里通常只需要说**主机别名**或**连接名**，不需要地址、端口和密码。',
    '',
    '## 工具',
    '',
    '| 工具 | 用途 |',
    '| --- | --- |',
    '| `hub_list` | 列出全部能力（主机、连接、技能、知识），可按关键词过滤 |',
    '| `hub_get` | 按 id 取一条能力的完整内容 |',
    '| `hub_search` | 在能力的名称、说明和正文里搜索 |',
    '| `hub_sync` | 立即从平台拉取最新数据 |',
    '| `hub_status` | 查看同步状态、版本和最近一次错误 |',
    '| `hub_bind` | 仅未绑定时使用：用平台给的绑定码绑定 |',
    '| `hub_config` | 查看或修改本机的同步间隔和自动同步开关 |',
    '| `ssh_hosts` | 列出可用的 SSH 主机及其说明 |',
    '| `ssh_exec` | 在指定主机上执行一条命令 |',
    '| `ssh_transfer` | 上传或下载单个文件 |',
    '| `db_list` | 列出数据库连接及其模式（只读 / 可写） |',
    '| `db_schema` | 查看表、字段、外键和用户写的业务说明 |',
    '| `db_query` | 执行一条查询 |',
    '| `db_exec` | 仅当连接允许写入时出现：执行一条写入语句 |',
    '',
    '## 怎么用',
    '',
    '- **服务器**：先 `ssh_hosts` 确认别名，再 `ssh_exec`。命令输出过长时工具会保留首尾并标明省略量。',
    '- **数据库**：先 `db_list`，再 `db_schema` 看表结构和业务说明，最后 `db_query`。写 SQL 之前不要猜表名和字段名。',
    '- **资料**：平台上的技能和知识已经作为 `hub-` 开头的独立技能安装；需要确认是否最新时用 `hub_get`。',
    '',
    '## 约定',
    '',
    '- 标注为只读的连接只能查询。用户需要写入时，请他到平台上把该连接改成可写。',
    '- 凭证由工具内部使用，不会出现在你的上下文里，也不要尝试去读本机的配置文件。',
    '- 是否允许某次操作由当前 agent 平台的权限设置决定；被拒绝时如实告诉用户。',
    '- 数据可能落后一个同步周期，做重要操作前先 `hub_sync`。',
    '- 工具名在有些平台上带服务前缀，例如 `mcp__agent_hub__ssh_exec`。',
  ].join('\n');
  return skillMarkdown(name, GUIDE_SKILL_DESCRIPTION, body);
}

export interface CapabilityIndexView {
  version: number;
  syncedAt: number;
  platform: string;
  sshHosts: Array<{
    alias: string;
    host: string;
    port: number;
    user: string;
    env?: string;
    tags: string[];
    description?: string;
  }>;
  dbConnections: Array<{
    name: string;
    engine: string;
    database: string;
    readOnly: boolean;
    notes?: string;
    tableCount?: number;
  }>;
  skills: Array<{ name: string; description: string; dir: string }>;
  knowledge: Array<{ name: string; description: string; dir: string }>;
}

function cell(value: string | undefined | null): string {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 把同步包整理成能力目录需要的字段。 */
export function indexViewOf(bundle: SyncBundle, platform = ''): CapabilityIndexView {
  const skills = bundle.skills.filter((s) => s.enabled);
  const knowledge = bundle.knowledge.filter((k) => k.enabled);
  return {
    version: bundle.v,
    syncedAt: bundle.serverTime,
    platform,
    sshHosts: bundle.sshHosts.map((h) => ({
      alias: h.alias,
      host: h.host,
      port: h.port,
      user: h.user,
      env: h.env,
      tags: h.tags ?? [],
      description: h.description,
    })),
    dbConnections: bundle.dbConnections.map((c) => ({
      name: c.name,
      // 目录是写给模型和人看的，用引擎的正式名称
      engine: ENGINE_LABELS[c.engine],
      database: c.database,
      readOnly: c.readOnly ?? true,
      notes: c.notes,
      tableCount: bundle.schemas[c.id]?.tables.length,
    })),
    skills: skills.map((s) => ({ name: s.name, description: s.description, dir: skillDirName('skill', s.name) })),
    knowledge: knowledge.map((k) => ({ name: k.name, description: k.description, dir: skillDirName('knowledge', k.name) })),
  };
}

/** 写给 MCP 服务端 instructions 的短说明：怎么用工具，以及当前有哪些能力。 */
export function instructionsMarkdown(view: CapabilityIndexView | null): string {
  const lines = [
    '# Agent Hub',
    '',
    '这里可以拿到用户在 Agent Hub 平台上统一维护的能力：SSH 主机、数据库连接（MySQL / Doris / PostgreSQL）、技能与知识。任务涉及登录或操作服务器、查数据库、需要用户沉淀的资料时，先用这里的工具，不要让用户重复提供地址和账号。',
    '',
    '- 先 `hub_list`（或 `hub_search`）看有哪些能力；`hub_get` 按 id 取完整内容。',
    '- 服务器：`ssh_hosts` 确认别名，再用 `ssh_exec` 执行命令、`ssh_transfer` 传输文件。对话里只需要主机别名。',
    '- 数据库：`db_list` → `db_schema` 看表结构和业务说明 → `db_query` 查询。标注为只读的连接只能查询。',
    '- 数据可能落后一个同步周期，重要操作前先 `hub_sync`；出问题看 `hub_status`。',
    '- 凭证由工具内部使用，不会出现在对话里，也不要去读本机的配置文件。是否允许某次操作由当前平台的权限设置决定。',
    '- 工具名在有些平台上带服务前缀，例如 `mcp__agent_hub__ssh_exec`。',
    '',
  ];
  if (!view) {
    lines.push('能力数据还没有同步到本机：调用 `hub_sync` 获取；如果提示未绑定，请用户提供平台上的绑定码并调用 `hub_bind`。');
    return lines.join('\n');
  }
  lines.push(`## 当前能力（同步于 ${formatTime(view.syncedAt)}，版本 ${view.version}）`, '');
  lines.push(`### SSH 主机（${view.sshHosts.length}）`, '');
  for (const h of view.sshHosts) {
    const tags = [h.env ?? '', ...h.tags].filter(Boolean).join('、');
    lines.push(`- ${h.alias}：${h.user}@${h.host}:${h.port}${tags ? `（${tags}）` : ''}${h.description ? ` — ${cell(h.description)}` : ''}`);
  }
  lines.push('', `### 数据库连接（${view.dbConnections.length}）`, '');
  for (const c of view.dbConnections) {
    lines.push(`- ${c.name}：${c.engine} / ${c.database}（${c.readOnly ? '只读' : '可写'}）${c.notes ? ` — ${cell(c.notes)}` : ''}`);
  }
  lines.push('', `### 技能（${view.skills.length}）`, '');
  for (const s of view.skills) lines.push(`- ${s.name}（目录 ${s.dir}）：${cell(s.description)}`);
  lines.push('', `### 知识（${view.knowledge.length}）`, '');
  for (const k of view.knowledge) lines.push(`- ${k.name}（目录 ${k.dir}）：${cell(k.description)}`);
  return lines.join('\n');
}

export function buildIndexSkill(view: CapabilityIndexView): string {
  const lines: string[] = [];
  lines.push('# Agent Hub 能力目录', '');
  lines.push(`> 同步时间 ${formatTime(view.syncedAt)}，版本 ${view.version}。本文件由平台数据自动生成，请勿手工修改。`, '');
  lines.push('## 怎么用', '');
  lines.push('- **服务器**：先用 `ssh_hosts` 查看主机，再用 `ssh_exec` 在指定主机上执行命令，用 `ssh_transfer` 传输文件。对话里只需要说主机别名。');
  lines.push('- **数据库**：先用 `db_list` 查看连接，用 `db_schema` 查看表结构和业务说明，再用 `db_query` 执行查询。标注为只读的连接只能查询。');
  lines.push('- **技能与知识**：下表中的条目已作为独立技能安装；内容以 `hub_get` 工具返回的为准，因为文件可能落后一个同步周期。');
  lines.push('- 这些数据可能已经更新，需要最新内容时先调用 `hub_sync`。');
  lines.push('');

  lines.push(`## SSH 主机（${view.sshHosts.length}）`, '');
  if (view.sshHosts.length === 0) lines.push('（暂无）', '');
  else {
    lines.push('| 别名 | 地址 | 用户 | 环境 / 标签 | 说明 |', '| --- | --- | --- | --- | --- |');
    for (const h of view.sshHosts) {
      const tags = [h.env ?? '', ...h.tags].filter(Boolean).join('、');
      lines.push(`| ${cell(h.alias)} | ${cell(h.host)}:${h.port} | ${cell(h.user)} | ${cell(tags)} | ${cell(h.description)} |`);
    }
    lines.push('');
  }

  lines.push(`## 数据库连接（${view.dbConnections.length}）`, '');
  if (view.dbConnections.length === 0) lines.push('（暂无）', '');
  else {
    lines.push('| 名称 | 引擎 | 库 | 模式 | 说明 |', '| --- | --- | --- | --- | --- |');
    for (const c of view.dbConnections) {
      const extra = c.tableCount !== undefined ? `（${c.tableCount} 张表）` : '';
      lines.push(
        `| ${cell(c.name)} | ${cell(c.engine)} | ${cell(c.database)}${extra} | ${c.readOnly ? '只读' : '可写'} | ${cell(c.notes)} |`,
      );
    }
    lines.push('');
  }

  lines.push(`## 技能（${view.skills.length}）`, '');
  if (view.skills.length === 0) lines.push('（暂无）', '');
  else {
    lines.push('| 技能目录 | 名称 | 说明 |', '| --- | --- | --- |');
    for (const s of view.skills) lines.push(`| ${cell(s.dir)} | ${cell(s.name)} | ${cell(s.description)} |`);
    lines.push('');
  }

  lines.push(`## 知识（${view.knowledge.length}）`, '');
  if (view.knowledge.length === 0) lines.push('（暂无）', '');
  else {
    lines.push('| 目录 | 名称 | 说明 |', '| --- | --- | --- |');
    for (const k of view.knowledge) lines.push(`| ${cell(k.dir)} | ${cell(k.name)} | ${cell(k.description)} |`);
    lines.push('');
  }
  return skillMarkdown(INDEX_SKILL_NAME, INDEX_SKILL_DESCRIPTION, lines.join('\n'));
}

/** 把一个技能条目变成 SKILL.md。 */
export function skillItem(skills: { name: string; description: string; body: string }): { dir: string; content: string } {
  return { dir: skillDirName('skill', skills.name), content: skillMarkdown(skillDirName('skill', skills.name), skills.description, skills.body) };
}

/** 知识条目包成技能：Markdown 原样放入，YAML / JSON 放进代码块，并说明它是一份资料。 */
export function knowledgeItem(item: { name: string; description: string; format: string; content: string }): { dir: string; content: string } {
  const dir = skillDirName('knowledge', item.name);
  const lang = item.format === 'yaml' ? 'yaml' : item.format === 'json' ? 'json' : '';
  const body =
    item.format === 'markdown'
      ? item.content
      : `以下是资料 \`${item.name}\` 的完整内容（${item.format}），按需引用，不要凭记忆改写其中的数据：\n\n\`\`\`${lang}\n${item.content}\n\`\`\``;
  const description = `资料：${item.description}`;
  return { dir, content: skillMarkdown(dir, description, body) };
}

/** 根据同步包生成需要落盘的全部技能（含能力目录）。 */
export function skillsFromBundle(bundle: SyncBundle, opts: { includeGuide?: boolean; platform?: string } = {}): MaterializeItem[] {
  const items: MaterializeItem[] = [];
  if (opts.includeGuide) items.push({ dir: GUIDE_SKILL_DIR, content: guideSkillMarkdown(opts.platform === 'workbuddy' ? GUIDE_SKILL_DIR : GUIDE_SKILL_NAME) });
  const skills = bundle.skills.filter((s) => s.enabled);
  const knowledge = bundle.knowledge.filter((k) => k.enabled);
  items.push({ dir: INDEX_SKILL_NAME, content: buildIndexSkill(indexViewOf(bundle, opts.platform ?? '')) });
  for (const s of skills) {
    const item = skillItem(s);
    // 附属文件跟着技能一起落盘；没有附属文件的不带 files 字段
    items.push(s.files.length > 0 ? { ...item, files: s.files.map(materializedFileOf) } : item);
  }
  for (const k of knowledge) items.push(knowledgeItem(k));
  return items;
}

/** 附属文件还原成字节：文本按 UTF-8 编码，二进制从 base64 解码。 */
function materializedFileOf(file: SkillFile): MaterializedFile {
  return { path: file.path, data: file.encoding === 'base64' ? Buffer.from(file.data, 'base64') : Buffer.from(file.data, 'utf8') };
}
