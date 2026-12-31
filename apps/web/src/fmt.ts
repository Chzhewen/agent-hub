import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
// 语言包要先导入才会注册，否则下面这一行会静默回落成英文
import 'dayjs/locale/zh-cn';
import type { TestResult } from '@hub/shared';

dayjs.extend(relativeTime);
dayjs.locale('zh-cn');

/**
 * 把连接测试结果拼成一句话。
 * 探测结果的 message 自带「连接成功：」前缀，这里去掉，免得和「连接正常」重复；detail（告警、stderr）跟在后面。
 */
export function testOutcome(name: string, result: TestResult): string {
  const specifics = (result.ok ? result.message.replace(/^连接成功[：:]?\s*/, '') : result.message).trim();
  const parts = [specifics, result.detail?.trim()].filter((text): text is string => Boolean(text));
  return `${name} ${result.ok ? '连接正常' : '连接失败'}${parts.length ? `：${parts.join('；')}` : ''}`;
}

export function formatTime(ms: number | null | undefined): string {
  return ms ? dayjs(ms).format('YYYY-MM-DD HH:mm:ss') : '—';
}

/** 多久以前。心跳这类看重"新不新鲜"的时间用它。 */
export function formatAgo(ms: number | null | undefined): string {
  return ms ? dayjs(ms).fromNow() : '—';
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`;
}

/** 凭证、绑定码这类只显示头尾的值。 */
export function maskSecret(value: string): string {
  return value.length <= 12 ? '••••••' : `${value.slice(0, 6)}••••••${value.slice(-4)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
