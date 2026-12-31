/**
 * 凭证加密：主密钥来自环境变量，或首次启动时自动生成到数据目录。
 * 每条凭证单独加密，AAD 绑定它自己的 id，密文换到别的记录上就解不开。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { TamperError, fromBase64Url, open, randomKeyBytes, seal, toBase64Url, utf8 } from '@hub/core';

export class SecretBox {
  private readonly key: Uint8Array;

  constructor(
    masterKeyEnv: string | null,
    dataDir: string,
    onGenerate: (keyFile: string) => void,
  ) {
    if (masterKeyEnv) {
      const bytes = fromBase64Url(masterKeyEnv);
      if (bytes.length !== 32) throw new Error('HUB_MASTER_KEY 必须是 base64url 编码的 32 字节');
      this.key = bytes;
      return;
    }
    const keyFile = `${dataDir}/master.key`;
    if (existsSync(keyFile)) {
      const bytes = fromBase64Url(readFileSync(keyFile, 'utf8').trim());
      if (bytes.length !== 32) throw new Error(`主密钥文件损坏：${keyFile}`);
      this.key = bytes;
      return;
    }
    this.key = randomKeyBytes();
    writeFileSync(keyFile, `${toBase64Url(this.key)}\n`, { mode: 0o600 });
    onGenerate(keyFile);
  }

  seal(id: string, plaintext: string): string {
    return Buffer.from(seal(utf8(plaintext), this.key, utf8(`secret:${id}`))).toString('base64');
  }

  unseal(id: string, ciphertext: string): string {
    try {
      return new TextDecoder().decode(open(new Uint8Array(Buffer.from(ciphertext, 'base64')), this.key, utf8(`secret:${id}`)));
    } catch (err) {
      if (err instanceof TamperError) throw new Error(`凭证 ${id} 无法解密：主密钥是否更换过？`);
      throw err;
    }
  }
}
