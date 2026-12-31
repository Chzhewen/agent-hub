/**
 * 平台服务入口。
 *   开发：pnpm dev（scripts/dev.mjs）—— 接口在 8787，页面由 Vite 在 5173 提供并代理 /api
 *   单端口：先 pnpm build，再 pnpm start —— 同一个端口（默认 5173）提供页面和接口
 */
import { hashPassword, verifyPassword, HostKeyStore } from '@hub/core';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { loadConfig, webDistExists } from './config.ts';
import { Db } from './db.ts';
import { createApp } from './routes.ts';
import { SecretBox } from './secretbox.ts';
import { Store } from './store.ts';

function main(): void {
  process.umask(0o077);
  const config = loadConfig();
  const db = new Db(resolve(config.dataDir, 'hub.db'));
  db.migrate();

  if (!config.masterKeyEnv && !existsSync(resolve(config.dataDir, 'master.key')) && db.get('SELECT 1 FROM secrets LIMIT 1')) {
    throw new Error('缺少原主密钥，请恢复主密钥再启动');
  }
  const secrets = new SecretBox(config.masterKeyEnv, config.dataDir, (keyFile) => {
    console.log(`已生成主密钥：${keyFile}`);
    console.log('  请备份这个文件。换机器或删除它之后，已保存的主机和数据库凭证将无法解密。');
  });
  const store = new Store(db, secrets);
  // 防止丢失或更换主密钥后继续写入无法一起恢复的数据。
  const sample = db.get<{ id: string; ciphertext: string }>('SELECT id, ciphertext FROM secrets LIMIT 1');
  if (sample) secrets.unseal(sample.id, sample.ciphertext);
  const existing = store.accountByUsername(config.adminUser);
  if (config.host !== '127.0.0.1' || !config.publicEndpoint.startsWith('http://127.0.0.1:')) {
    if (existing ? verifyPassword('admin123', existing.password_hash) : !config.adminPassword || config.adminPassword === 'admin123') throw new Error('远程部署不能使用默认管理员密码，请先在本机修改');
  }
  if (!existing) store.ensureAdmin(config.adminUser, hashPassword(config.adminPassword));
  const hostKeys = new HostKeyStore(resolve(config.dataDir, 'known_hosts.json'));

  const app = createApp({ config, store, hostKeys });

  // 构建过前端时，同一个端口顺带提供页面（单端口模式）
  if (webDistExists(config)) {
    // 没匹配上的接口路径直接 404，不要落到页面上
    app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));
    // serveStatic 的 root 是相对当前工作目录的路径
    const root = relative(process.cwd(), config.webDistDir);
    app.get('*', serveStatic({ root }));
    // 前端是单页应用：找不到文件的路径回 index.html
    app.get('*', serveStatic({ root, path: 'index.html' }));
  }

  serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    const address = `http://${config.host}:${info.port}`;
    console.log(`Agent Hub 已启动`);
    console.log(`  接口地址：${address}/api`);
    console.log(`  插件连接平台用的地址：${config.publicEndpoint}`);
    if (webDistExists(config)) console.log(`  页面地址：${address}/`);
    else console.log('  页面：还没有构建前端。开发用 pnpm dev；或先 pnpm build 再 pnpm start');
    console.log(`  数据目录：${config.dataDir}`);
    console.log('  请使用管理员账号登录，首次使用请修改初始密码。');
  });
}

main();
