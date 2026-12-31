/** 插件里各处共用的小工具：错误转文字、时间格式。 */

export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 本地时间，精确到分钟。 */
export function formatTime(ms: number | null | undefined): string {
  if (!ms) return '从未';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
