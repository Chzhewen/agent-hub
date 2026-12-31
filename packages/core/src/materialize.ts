/**
 * 把技能落到某个 agent 平台的用户级技能目录。
 * 只管理带 hub- 前缀的目录：每次全量重写，上次写过、这次没有的会被删掉。
 * 技能可以带附属文件（脚本、参考资料），写在技能目录下对应的相对路径。
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { safeSkillFilePath } from '@hub/shared/skill-files';
export { safeSkillFilePath };

const SAFE_DIR = /^hub-[a-z0-9][a-z0-9-]*$/;
export interface MaterializedFile {
  /** 相对技能目录的路径，用 / 分隔。 */
  path: string;
  data: Uint8Array;
}

export interface MaterializeItem {
  dir: string;
  content: string;
  files?: MaterializedFile[];
}

export interface MaterializeResult {
  root: string;
  written: string[];
  removed: string[];
  /** 个别附属文件写不进去时记在这里；其余内容照常落盘。 */
  errors: string[];
}

interface MaterializeState {
  version: 1;
  dirs: string[];
}

async function readState(statePath: string): Promise<MaterializeState> {
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<MaterializeState>;
    return { version: 1, dirs: Array.isArray(parsed.dirs) ? parsed.dirs.filter((d) => typeof d === 'string') : [] };
  } catch {
    return { version: 1, dirs: [] };
  }
}

async function writeAtomic(target: string, content: string | Uint8Array): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content);
  await rename(tmp, target);
}

export async function materializeSkills(root: string, statePath: string, items: MaterializeItem[]): Promise<MaterializeResult> {
  for (const item of items) {
    if (!SAFE_DIR.test(item.dir)) throw new Error(`拒绝写入不安全的技能目录名：${item.dir}`);
  }
  const wanted = new Set(items.map((i) => i.dir));
  if (wanted.size !== items.length) throw new Error('技能目录名重复');
  const previous = await readState(statePath);

  await mkdir(root, { recursive: true });
  const result: MaterializeResult = { root, written: [], removed: [], errors: [] };

  for (const dir of previous.dirs) {
    // 只清理我们自己写过、且名字仍在安全范围内的目录
    if (wanted.has(dir) || !SAFE_DIR.test(dir)) continue;
    await rm(join(root, dir), { recursive: true, force: true });
    result.removed.push(dir);
  }

  for (const item of items) {
    const dirPath = join(root, item.dir);
    // 整目录重建，避免旧版本遗留的附加文件
    await rm(dirPath, { recursive: true, force: true });
    await mkdir(dirPath, { recursive: true });
    await writeAtomic(join(dirPath, 'SKILL.md'), item.content);
    for (const file of item.files ?? []) {
      const safe = safeSkillFilePath(file.path);
      // 路径在导入时已经检查过，这里再查一遍：写错位置的后果比少一个文件严重得多
      if (!safe) {
        result.errors.push(`${item.dir}/${file.path}：路径不安全，没有写入`);
        continue;
      }
      try {
        const target = join(dirPath, safe);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, file.data);
      } catch (err) {
        result.errors.push(`${item.dir}/${safe}：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    result.written.push(item.dir);
  }

  await mkdir(dirname(statePath), { recursive: true });
  await writeAtomic(statePath, JSON.stringify({ version: 1, dirs: items.map((i) => i.dir) } satisfies MaterializeState));
  return result;
}
