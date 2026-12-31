import { describe, expect, it } from 'vitest';
import { TamperError, deriveKey, hashPassword, open, randomKeyBytes, seal, utf8, verifyPassword } from '../src/crypto.ts';

describe('crypto', () => {
  it('加解密往返', () => {
    const key = randomKeyBytes();
    const aad = utf8('bundle:device-1');
    const sealed = seal(utf8('hello 你好 {"password":"s3cret"}'), key, aad);
    expect(Buffer.from(open(sealed, key, aad)).toString('utf8')).toBe('hello 你好 {"password":"s3cret"}');
    // 密文里不能出现明文
    expect(Buffer.from(sealed).includes('s3cret')).toBe(false);
  });

  it('每次加密的输出都不同（随机 nonce）', () => {
    const key = randomKeyBytes();
    const aad = utf8('a');
    expect(Buffer.from(seal(utf8('same'), key, aad)).toString('hex')).not.toBe(
      Buffer.from(seal(utf8('same'), key, aad)).toString('hex'),
    );
  });

  it('内容被改动一个字节就拒绝', () => {
    const key = randomKeyBytes();
    const aad = utf8('a');
    const sealed = seal(utf8('payload'), key, aad);
    sealed[sealed.length - 3]! ^= 0x01;
    expect(() => open(sealed, key, aad)).toThrow(TamperError);
  });

  it('密钥不对或用途标识不对都拒绝', () => {
    const key = randomKeyBytes();
    const sealed = seal(utf8('payload'), key, utf8('manifest'));
    expect(() => open(sealed, randomKeyBytes(), utf8('manifest'))).toThrow(TamperError);
    expect(() => open(sealed, key, utf8('bundle'))).toThrow(TamperError);
  });

  it('拒绝长度不是 32 字节的密钥和过短的密文', () => {
    expect(() => seal(utf8('x'), new Uint8Array(16), utf8('a'))).toThrow(/32 字节/);
    expect(() => open(new Uint8Array(10), randomKeyBytes(), utf8('a'))).toThrow(TamperError);
  });

  it('HKDF 派生稳定且不同用途得到不同密钥', () => {
    const ikm = randomKeyBytes();
    expect(Buffer.from(deriveKey(ikm, 's', 'a')).toString('hex')).toBe(Buffer.from(deriveKey(ikm, 's', 'a')).toString('hex'));
    expect(Buffer.from(deriveKey(ikm, 's', 'a')).toString('hex')).not.toBe(Buffer.from(deriveKey(ikm, 's', 'b')).toString('hex'));
  });

  it('登录口令只存散列', () => {
    const stored = hashPassword('correct horse');
    expect(stored).not.toContain('correct horse');
    expect(verifyPassword('correct horse', stored)).toBe(true);
    expect(verifyPassword('wrong', stored)).toBe(false);
    expect(verifyPassword('x', 'not-a-hash')).toBe(false);
  });
});
