/**
 * 加密原语：AES-256-GCM 信封、HKDF 派生、口令散列。
 * 服务端用来加密落盘凭证，插件和同步接口用来自动加解密传输内容。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';

export const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class TamperError extends Error {
  constructor(message = '数据校验失败：内容被篡改或密钥不正确') {
    super(message);
    this.name = 'TamperError';
  }
}

export function randomKeyBytes(): Uint8Array {
  return new Uint8Array(randomBytes(KEY_BYTES));
}

export function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error('不是合法的 base64url 字符串');
  return new Uint8Array(Buffer.from(text, 'base64url'));
}

export function sha256Hex(data: string | Uint8Array): string {
  const buf = typeof data === 'string' ? utf8(data) : data;
  return createHash('sha256').update(buf).digest('hex');
}

/** HKDF-SHA256 派生子密钥，让一把主密钥可以安全地用在多个用途上。 */
export function deriveKey(ikm: Uint8Array, salt: string, info: string, length = KEY_BYTES): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', ikm, utf8(salt), utf8(info), length));
}

/** 加密并附上认证标签。输出格式：nonce(12) | ciphertext | tag(16)。 */
export function seal(plain: Uint8Array, key: Uint8Array, aad: Uint8Array): Uint8Array {
  assertKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return new Uint8Array(Buffer.concat([nonce, body]));
}

/** 解密并校验标签；任何改动都会抛出 TamperError。 */
export function open(sealed: Uint8Array, key: Uint8Array, aad: Uint8Array): Uint8Array {
  assertKey(key);
  const buf = Buffer.from(sealed);
  if (buf.length < NONCE_BYTES + TAG_BYTES) throw new TamperError('信封长度不合法');
  const nonce = buf.subarray(0, NONCE_BYTES);
  const ciphertext = buf.subarray(NONCE_BYTES, buf.length - TAG_BYTES);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  try {
    return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  } catch {
    throw new TamperError();
  }
}

function assertKey(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new Error(`密钥必须是 ${KEY_BYTES} 字节，实际 ${key.length}`);
}

// ---------- 登录口令 ----------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  const hash = scryptSync(password, salt, expected.length, {
    N: Number(parts[1]),
    r: Number(parts[2]),
    p: Number(parts[3]),
  });
  return hash.length === expected.length && timingSafeEqual(hash, expected);
}
