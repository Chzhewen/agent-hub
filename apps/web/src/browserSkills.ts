import { SKILL_FILE_MAX_BYTES, SKILL_FILES_MAX_BYTES, SKILL_FILES_MAX_COUNT, type SkillFile } from '@hub/shared';
import { clampDescription, firstParagraph, parseSkillMarkdown, safeSkillFilePath, SKILL_BODY_MAX, suggestSkillName } from '@hub/shared/skill-files';
import { api, errorText } from './api.ts';

/** 只检查所选目录本身及直接子目录。识别到单个技能时，不把它的示例目录当作独立技能。 */
export async function previewSkills(files: File[], existing: Set<string>) {
  const entries = files.filter((file) => file.webkitRelativePath &&
    !file.webkitRelativePath.split('/').some((part) => part.startsWith('.') || part === 'node_modules'));
  const manifests = entries.filter((file) => file.name.toLowerCase() === 'skill.md');
  const single = manifests.find((file) => file.webkitRelativePath.split('/').length === 2);
  const roots = single ? [single] : manifests.filter((file) => file.webkitRelativePath.split('/').length === 3);
  const seen = new Map<string, string>();
  const result = [];
  for (const manifest of roots) {
    const dir = manifest.webkitRelativePath.slice(0, -manifest.name.length - 1);
    const dirName = dir.split('/').at(-1)!;
    if (dirName.startsWith('hub-') || dirName.startsWith('install-agent-hub-')) continue;
    const attachments = entries.filter((file) => file !== manifest && file.webkitRelativePath.startsWith(dir + '/'));
    let error: string | undefined;
    let parsed = parseSkillMarkdown('');
    try {
      if (manifest.size > SKILL_BODY_MAX * 2) throw new Error('SKILL.md 文件过大');
      parsed = parseSkillMarkdown(await manifest.text());
      if (parsed.name?.startsWith('install-agent-hub-')) continue;
      if (!parsed.body || parsed.body.length > SKILL_BODY_MAX) throw new Error('技能正文为空或超过 20 万字符');
    } catch (err) {
      error = errorText(err);
    }
    const name = parsed.name?.trim() || dirName;
    const suggestedName = suggestSkillName(name);
    const duplicateOf = seen.get(suggestedName);
    if (!error && !duplicateOf) seen.set(suggestedName, dir);
    result.push({
      dir, dirName, root: dir, name, suggestedName, description: clampDescription(parsed.description) || firstParagraph(parsed.body),
      body: parsed.body, exists: existing.has(suggestedName), error, duplicateOf, attachments,
      extraFiles: attachments.length, extraBytes: attachments.reduce((n, file) => n + file.size, 0),
    });
  }
  return result;
}

// 确认后才读取选中项的附属文件。分块转换，避免大文件超出函数参数个数限制。
async function encode(file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function uploadSkills(skills: Awaited<ReturnType<typeof previewSkills>>, selected: string[]) {
  const imported = [];
  const failed: string[] = [];
  for (const skill of skills) {
    if (!selected.includes(skill.dir) || skill.exists || skill.error || skill.duplicateOf) continue;
    try {
      let size = 0;
      const files: SkillFile[] = [];
      for (const file of skill.attachments) {
        const path = safeSkillFilePath(file.webkitRelativePath.slice(skill.dir.length + 1));
        if (!path || file.size > SKILL_FILE_MAX_BYTES || size + file.size > SKILL_FILES_MAX_BYTES || files.length >= SKILL_FILES_MAX_COUNT) continue;
        files.push({ path, encoding: 'base64', data: await encode(file) });
        size += file.size;
      }
      const { suggestedName: name, dirName, description, body } = skill;
      await api.post('/api/skills', { name, description, body, files, enabled: true });
      imported.push({ name, dirName, fileCount: files.length, skippedFiles: skill.extraFiles - files.length });
    } catch (err) {
      failed.push(skill.dirName + '：' + errorText(err));
    }
  }
  return { dryRun: false as const, imported, skipped: [], failed };
}
