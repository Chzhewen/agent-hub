/**
 * 开发模式：先打包插件，再同时启动接口（8787）和页面（5173，/api 代理到接口）。
 * 自己起进程而不用 pnpm --parallel，是因为 Windows 的 cmd 里没法用"HUB_PORT=8787 node ..."的写法设置环境变量。
 * 构建后的单端口模式不需要这个脚本：pnpm build && pnpm start。
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { buildPlugin } from '../packages/plugin/build.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API_PORT = '8787';
const WEB_PORT = 5173;

await buildPlugin({ logLevel: 'warning' });

const require = createRequire(join(ROOT, 'apps', 'web', 'package.json'));
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href);
const vite = await createServer({ root: join(ROOT, 'apps', 'web'), server: { port: WEB_PORT, strictPort: true } });
await vite.listen();
vite.printUrls();

// 接口用 --watch：改了服务端代码自动重启
const api = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--watch', 'apps/server/src/main.ts'], {
  cwd: ROOT,
  env: { ...process.env, HUB_PORT: API_PORT },
  stdio: 'inherit',
});
api.on('exit', (code) => {
  console.log(`\n[接口] 已退出，退出码 ${code}。开发模式结束。`);
  void shutdown(code ?? 0);
});

let closing = false;
async function shutdown(code) {
  if (closing) return;
  closing = true;
  // Windows 上要连子进程一起结束：--watch 的监管进程下面还有真正干活的进程，否则端口会被占着
  if (api.exitCode === null) {
    if (process.platform === 'win32') spawn('taskkill', ['/pid', String(api.pid), '/T', '/F'], { stdio: 'ignore' });
    else {
      // --watch 的监管进程收到 SIGTERM 时会把它转给真正干活的子进程
      api.kill('SIGTERM');
    }
  }
  await vite.close().catch(() => undefined);
  process.exitCode = code;
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));
console.log(`\n开发模式已启动：页面 http://localhost:${WEB_PORT}（接口在 ${API_PORT}）。按 Ctrl+C 结束。\n`);
