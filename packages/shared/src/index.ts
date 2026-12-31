/**
 * 平台、插件、服务端共用的数据契约。
 * 这里只放类型、常量和输入校验，不放任何运行逻辑。
 */
import { z } from 'zod';

// ---------- 平台 ----------

export const PLATFORMS = ['zcode', 'codex', 'dsh', 'workbuddy'] as const;
export type Platform = (typeof PLATFORMS)[number];
export const PLATFORM_LABELS: Record<Platform, string> = {
  zcode: 'ZCode',
  codex: 'Codex',
  dsh: 'DSH',
  workbuddy: 'WorkBuddy',
};

/** 本项目导出时使用本地插件市场的客户端，其余客户端直接配置 MCP。 */
export function usesMarketplace(platform: Platform): platform is 'zcode' | 'codex' {
  return platform === 'zcode' || platform === 'codex';
}

// ---------- 通用 ----------

export interface TestResult {
  ok: boolean;
  at: number;
  durationMs: number;
  message: string;
  detail?: string;
}

export const ID_PATTERN = /^[a-zA-Z0-9_-]{4,64}$/;

export function newId(prefix: string): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `${prefix}_${hex}`;
}

// ---------- SSH 主机 ----------

export const SSH_AUTH_KINDS = ['password', 'key'] as const;
export type SshAuthKind = (typeof SSH_AUTH_KINDS)[number];

export interface SshHostInput {
  alias: string;
  host: string;
  port: number;
  user: string;
  authKind: SshAuthKind;
  /** 只写字段：服务端加密保存，接口从不回传。 */
  password?: string;
  privateKey?: string;
  passphrase?: string;
  env?: string;
  tags?: string[];
  description?: string;
  proxyJump?: string[];
  timeoutMs?: number;
}

export interface SshHost extends Omit<SshHostInput, 'password' | 'privateKey' | 'passphrase'> {
  id: string;
  hasSecret: boolean;
  createdAt: number;
  updatedAt: number;
  lastTest: TestResult | null;
}

export const sshHostInputSchema = z.object({
  alias: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9][\w.-]*$/, '别名只能包含字母、数字、下划线、点、连字符'),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535).default(22),
  user: z.string().trim().min(1).max(128),
  authKind: z.enum(SSH_AUTH_KINDS).default('password'),
  password: z.string().max(4096).optional(),
  privateKey: z.string().max(65536).optional(),
  passphrase: z.string().max(4096).optional(),
  env: z.string().trim().max(32).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(20).default([]),
  description: z.string().trim().max(1000).optional(),
  proxyJump: z.array(z.string().trim().min(1).max(64)).max(8).default([]),
  timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
});

export type SshHostInputValidated = z.infer<typeof sshHostInputSchema>;

// ---------- 数据库连接 ----------

export const DB_ENGINES = ['mysql', 'doris', 'postgres'] as const;
export type DbEngine = (typeof DB_ENGINES)[number];
export const ENGINE_LABELS: Record<DbEngine, string> = {
  mysql: 'MySQL',
  doris: 'Doris',
  postgres: 'PostgreSQL',
};
/** 各引擎默认端口 */
export const ENGINE_DEFAULT_PORT: Record<DbEngine, number> = {
  mysql: 3306,
  doris: 9030,
  postgres: 5432,
};

export interface DbConnectionInput {
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  /** 只写字段。 */
  password?: string;
  ssl?: boolean;
  /** 经由哪台 SSH 主机跳转（预留字段，第一版不建隧道）。 */
  sshHostId?: string | null;
  readOnly?: boolean;
  rowLimit?: number;
  queryTimeoutSec?: number;
  redactColumns?: string[];
  notes?: string;
}

export interface DbConnection extends Omit<DbConnectionInput, 'password'> {
  id: string;
  hasSecret: boolean;
  createdAt: number;
  updatedAt: number;
  lastTest: TestResult | null;
  lastCollectedAt: number | null;
}

export const dbConnectionInputSchema = z.object({
  name: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9][\w.-]*$/, '名称只能包含字母、数字、下划线、点、连字符'),
  engine: z.enum(DB_ENGINES),
  host: z.string().trim().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  database: z.string().trim().min(1).max(255),
  user: z.string().trim().min(1).max(128),
  password: z.string().max(4096).optional(),
  ssl: z.boolean().default(false),
  sshHostId: z.string().nullable().optional(),
  readOnly: z.boolean().default(true),
  rowLimit: z.number().int().min(1).max(10_000).default(500),
  queryTimeoutSec: z.number().int().min(1).max(600).default(30),
  redactColumns: z.array(z.string().trim().min(1).max(128)).max(200).default([]),
  notes: z.string().trim().max(4000).optional(),
});

export type DbConnectionInputValidated = z.infer<typeof dbConnectionInputSchema>;

// ---------- 表结构 ----------

export interface SchemaForeignKey {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  key: string;
  extra: string;
  comment: string;
  /** 人在平台上写的业务说明。 */
  note: string;
}

export interface SchemaTable {
  schema: string;
  name: string;
  type: string;
  comment: string;
  /** 人在平台上写的业务说明。 */
  note: string;
  rows: number | null;
  columns: SchemaColumn[];
  foreignKeys: SchemaForeignKey[];
}

export interface DbSchema {
  engine: DbEngine;
  database: string;
  collectedAt: number;
  tables: SchemaTable[];
  warnings: string[];
}

export interface Annotation {
  schemaName: string;
  tableName: string;
  columnName: string | null;
  note: string;
}

// ---------- 技能与知识 ----------

export interface SkillInput {
  name: string;
  description: string;
  /** SKILL.md 正文（不含 frontmatter）。 */
  body: string;
  enabled?: boolean;
  /** 附属文件（脚本、参考资料）。更新时不传表示保持不变。 */
  files?: SkillFile[];
}

/** 技能的附属文件：随技能一起同步，落盘到技能目录下对应的相对路径。 */
export interface SkillFile {
  /** 相对技能目录的路径，用 / 分隔。 */
  path: string;
  encoding: 'utf8' | 'base64';
  data: string;
}

/** 接口里给的附属文件清单，不带内容。 */
export interface SkillFileInfo {
  path: string;
  /** 原始大小（字节）。 */
  size: number;
}

export interface Skill extends Required<SkillInput> {
  id: string;
  createdAt: number;
  updatedAt: number;
}

/** 接口里返回的技能：附属文件只给清单，内容只进同步包。 */
export type SkillView = Omit<Skill, 'files'> & { files: SkillFileInfo[] };

/** 附属文件的上限：单个文件、每个技能的总量、个数。超出的在导入时跳过并告知。 */
export const SKILL_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const SKILL_FILES_MAX_BYTES = 4 * 1024 * 1024;
export const SKILL_FILES_MAX_COUNT = 500;

const textEncoder = new TextEncoder();

/** 附属文件解码后的大小（字节）。base64 末尾补位的 = 不算。 */
export function skillFileBytes(file: SkillFile): number {
  if (file.encoding === 'base64') return Math.floor((file.data.replace(/=+$/, '').length * 3) / 4);
  return textEncoder.encode(file.data).length;
}

export const skillFileSchema = z.object({
  path: z.string().min(1).max(500),
  encoding: z.enum(['utf8', 'base64']),
  // base64 后的长度按原始上限换算，留出填充的余量
  data: z.string().max(Math.ceil((SKILL_FILE_MAX_BYTES / 3) * 4) + 4),
});

export const skillInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, '技能名只能是小写字母、数字和连字符'),
  description: z.string().trim().min(1).max(1024),
  body: z.string().min(1).max(200_000),
  enabled: z.boolean().default(true),
  files: z
    .array(skillFileSchema)
    .max(SKILL_FILES_MAX_COUNT, `附属文件最多 ${SKILL_FILES_MAX_COUNT} 个`)
    .refine((files) => files.every((file) => skillFileBytes(file) <= SKILL_FILE_MAX_BYTES), `单个附属文件不能超过 ${SKILL_FILE_MAX_BYTES / 1024 / 1024} MB`)
    .refine((files) => files.reduce((sum, file) => sum + skillFileBytes(file), 0) <= SKILL_FILES_MAX_BYTES, `附属文件总大小不能超过 ${SKILL_FILES_MAX_BYTES / 1024 / 1024} MB`)
    .optional(),
});

export type SkillInputValidated = z.output<typeof skillInputSchema>;

export const KNOWLEDGE_FORMATS = ['markdown', 'yaml', 'json'] as const;
export type KnowledgeFormat = (typeof KNOWLEDGE_FORMATS)[number];

export interface KnowledgeInput {
  name: string;
  description: string;
  format: KnowledgeFormat;
  content: string;
  enabled?: boolean;
}

export interface Knowledge extends Required<KnowledgeInput> {
  id: string;
  createdAt: number;
  updatedAt: number;
}

export const knowledgeInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, '知识库名只能是小写字母、数字和连字符'),
  description: z.string().trim().min(1).max(1024),
  format: z.enum(KNOWLEDGE_FORMATS),
  content: z.string().min(1).max(500_000),
  enabled: z.boolean().default(true),
});

export type KnowledgeInputValidated = z.output<typeof knowledgeInputSchema>;

// ---------- 设备与同步 ----------

export const SYNC_DEFAULT_INTERVAL_SEC = 300;
export const SYNC_MIN_INTERVAL_SEC = 30;

/** 一个导出的插件对应一台设备；同步凭证只读、可撤销。 */
/** null 明确授权全部（含未来新增），空数组不授权任何目标。 */
export const deviceScopeSchema = z.object({
  sshHostIds: z.array(z.string().min(1).max(64)).max(5000).nullable().default([]),
  dbConnectionIds: z.array(z.string().min(1).max(64)).max(5000).nullable().default([]),
});
export type DeviceScope = z.output<typeof deviceScopeSchema>;

export interface Device extends DeviceScope {
  activatedAt: number | null;
  id: string;
  name: string;
  platform: Platform;
  intervalSec: number;
  autoSync: boolean;
  createdAt: number;
  lastSyncAt: number | null;
  lastVersion: number | null;
  /** 最近一次心跳：插件每回来问有没有新版本都会更新，数据没变化也算；lastSyncAt 只在真正取走同步包时更新。 */
  lastHeartbeatAt: number | null;
  revokedAt: number | null;
}

export const deviceInputSchema = deviceScopeSchema.extend({
  name: z.string().trim().min(1).max(64),
  platform: z.enum(PLATFORMS),
  intervalSec: z.number().int().min(SYNC_MIN_INTERVAL_SEC).max(86_400).default(SYNC_DEFAULT_INTERVAL_SEC),
  autoSync: z.boolean().default(true),
});

/** 同步清单：只有版本号，体积很小，用来判断是否需要拉包。 */
export interface SyncManifest {
  v: number;
  serverTime: number;
  counts: { sshHosts: number; dbConnections: number; skills: number; knowledge: number };
}

/** 同步快照只包含授权目标的元数据。连接时单独请求带凭证的目标。 */
export interface SyncBundle {
  v: number;
  serverTime: number;
  sshHosts: (SshHost & { password?: string; privateKey?: string; passphrase?: string })[];
  dbConnections: (DbConnection & { password?: string })[];
  skills: Skill[];
  knowledge: Knowledge[];
  /** key 为连接 id。已采集的表结构，带人工写的业务说明。 */
  schemas: Record<string, DbSchema>;
}

export interface SyncAck {
  v: number;
  status: 'ok' | 'error';
  message?: string;
  agentVersion?: string;
}

/** 插件里的配置文件（导出时生成，放在插件根目录）。 */
export interface PluginConfig {
  version: 1;
  endpoint: string;
  deviceId: string;
  syncKey: string;
  platform: Platform;
  intervalSec: number;
  autoSync: boolean;
  deviceName: string;
}

// ---------- 概览 ----------

export interface Overview {
  sshHosts: number;
  dbConnections: number;
  tables: number;
  skills: number;
  knowledge: number;
  devices: number;
  capabilityVersion: number;
  dshImport: { available: boolean; sshPath: string | null; datasourcePath: string | null; importedAt: number | null };
}

// ---------- 账号 ----------

/** 用户管理页的一行。只有内置管理员（HUB_ADMIN_USER 指定的账号）能看。 */
export interface UserInfo {
  id: string;
  username: string;
  createdAt: number;
  isAdmin: boolean;
  /** 名下的数据量：删除前给管理员看一眼会删掉什么。 */
  counts: { sshHosts: number; dbConnections: number; skills: number; knowledge: number; devices: number };
}

/** 字母（含中文）、数字、下划线、点和连字符，以字母或数字开头。 */
export const USERNAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,63}$/u;

export const userCreateSchema = z.object({
  username: z.string().trim().regex(USERNAME_PATTERN, '用户名只能是 2–64 个字符，可用字母、数字、下划线、点和连字符，以字母或数字开头'),
  password: z.string().min(8, '密码至少 8 位').max(128, '密码最多 128 位'),
});

/** 修改自己的密码：要带上当前密码。 */
export const passwordChangeSchema = z.object({
  currentPassword: z.string().min(1, '请输入当前密码').max(1024),
  newPassword: z.string().min(8, '新密码至少 8 位').max(128, '新密码最多 128 位'),
});

/** 管理员重置别人的密码。 */
export const passwordResetSchema = z.object({
  newPassword: z.string().min(8, '密码至少 8 位').max(128, '密码最多 128 位'),
});
