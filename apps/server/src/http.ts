/** HTTP 层的小工具：统一错误类型、请求体校验、路径参数检查。 */
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Context } from 'hono';
import type { ZodErrorMap, ZodTypeAny } from 'zod';

export class HttpError extends Error {
  readonly status: ContentfulStatusCode;

  constructor(status: ContentfulStatusCode, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** 校验失败时给中文字段名和原因。 */
const zhErrorMap: ZodErrorMap = (issue, ctx) => {
  switch (issue.code) {
    case 'invalid_type':
      return { message: issue.received === 'undefined' ? '缺少必填项' : `类型应为 ${issue.expected}` };
    case 'too_small':
      return {
        message:
          typeof issue.minimum === 'number'
            ? issue.type === 'string'
              ? `至少 ${issue.minimum} 个字符`
              : `不能小于 ${issue.minimum}`
            : '内容太短',
      };
    case 'too_big':
      return {
        message:
          typeof issue.maximum === 'number'
            ? issue.type === 'string'
              ? `最多 ${issue.maximum} 个字符`
              : `不能大于 ${issue.maximum}`
            : '内容太长',
      };
    case 'invalid_enum_value':
      return { message: `只能是：${issue.options.map(String).join(' / ')}` };
    case 'invalid_string':
      return { message: '格式不正确' };
    default:
      return { message: ctx.defaultError };
  }
};

/** 解析 JSON 请求体并用 schema 校验；返回值类型是 schema 的输出类型（带默认值）。不合法时返回 400 和具体原因。 */
export async function parseJson<S extends ZodTypeAny>(c: Context, schema: S): Promise<S['_output']> {
  // 空请求体按空对象处理，方便"没有参数"的动作类接口
  const text = await c.req.text().catch(() => '');
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpError(400, '请求体不是合法的 JSON');
    }
  }
  const result = schema.safeParse(raw, { errorMap: zhErrorMap });
  if (!result.success) {
    const details = result.error.issues.map((issue) => `${issue.path.join('.') || '请求体'}：${issue.message}`);
    throw new HttpError(400, details.join('；'));
  }
  return result.data;
}

export function pathId(c: Context, name: string): string {
  const value = c.req.param(name) ?? '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new HttpError(400, `${name} 不合法`);
  return value;
}

export function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Hono 的响应体要 ArrayBuffer，不是 Node 风格的 Buffer 视图。 */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
