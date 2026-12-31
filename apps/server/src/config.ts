/** 运行配置：全部来自环境变量，未设置时用适合本机开发的默认值。 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { defaultDshPaths, defaultSkillRoots, type DshPaths } from '@hub/core';

/** 仓库根目录（apps/server 的上两级）。 */
export const REPO_ROOT = resolve(import.meta.dirname, '../../..');

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** 前端构建产物目录；存在时由同一个端口提供页面。 */
  webDistDir: string;
  pluginBundlePath: string;
  adminUser: string;
  adminPassword: string;
  /** 插件访问平台用的地址。默认本机。 */
  publicEndpoint: string;
  /** 允许平台直接读取本机文件做导入（DSH 的主机与数据源、本机的技能目录；开发阶段在本机运行时打开）。 */
  allowLocalImport: boolean;
  /** 本机 DSH 桌面版保存主机与数据源的文件位置。 */
  dshPaths: DshPaths;
  /** 导入技能时默认扫描的目录：各 agent 平台在本机读取技能的位置。 */
  skillRoots: string[];
  /** 主密钥（base64url 的 32 字节）；未设置时自动生成到数据目录。 */
  masterKeyEnv: string | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env.HUB_MASTER_KEY_FILE && env.HUB_MASTER_KEY) throw new Error('只能设置一个主密钥来源');
  const key = env.HUB_MASTER_KEY_FILE ? readFileSync(env.HUB_MASTER_KEY_FILE, 'utf8').trim() : env.HUB_MASTER_KEY;
  if (env.HUB_MASTER_KEY_FILE && !key) throw new Error('外部主密钥文件为空');
  const port = Number(env.HUB_PORT ?? 5173);
  const host = env.HUB_HOST ?? '127.0.0.1';
  const skillRoots = (env.HUB_SKILL_ROOTS ?? '').split(';').map((dir) => dir.trim()).filter(Boolean);
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 5173,
    dataDir: env.HUB_DATA_DIR ? resolve(env.HUB_DATA_DIR) : resolve(REPO_ROOT, 'data'),
    webDistDir: resolve(REPO_ROOT, 'apps/web/dist'),
    pluginBundlePath: resolve(REPO_ROOT, 'packages/plugin/dist/server.mjs'),
    adminUser: env.HUB_ADMIN_USER ?? 'admin',
    adminPassword: env.HUB_ADMIN_PASSWORD ?? 'admin123',
    publicEndpoint: env.HUB_PUBLIC_ENDPOINT ?? `http://127.0.0.1:${port}`,
    allowLocalImport: env.HUB_ALLOW_LOCAL_IMPORT !== '0',
    dshPaths: defaultDshPaths(homedir(), env),
    skillRoots: skillRoots.length > 0 ? skillRoots : defaultSkillRoots(homedir()),
    masterKeyEnv: key ?? null,
  };
}

export function webDistExists(config: Config): boolean {
  return existsSync(resolve(config.webDistDir, 'index.html'));
}
