/**
 * 插件入口。打包后是 dist/server.mjs，用 node 直接运行：
 *   node dist/server.mjs                 MCP 服务（stdio）：agent 平台加载插件时用的方式
 *   node dist/server.mjs doctor          检查绑定、同步状态和平台连通性
 *   node dist/server.mjs bind <绑定码>   用平台给的绑定码绑定这台设备
 *   node dist/server.mjs sync            立即同步一次
 *   node dist/server.mjs config [...]    查看或修改这台设备的同步设置
 *   node dist/server.mjs hostkeys [...]  查看或清除这台设备记录的主机指纹
 * MCP 模式下标准输出只能有协议消息，其它输出一律写标准错误。
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMcp } from './app.ts';
import { runCli } from './cli.ts';
import { describeError } from './format.ts';
export { installFromSkill } from './install.ts';

/** 只有被 node 直接运行时才执行；被打包进别的程序或被测试导入时不执行。 */
export function isEntryPoint(argv = process.argv): boolean {
  const entry = argv[1];
  if (!entry) return false;
  try {
    const same = (path: string) => (process.platform === 'win32' ? realpathSync(path).toLowerCase() : realpathSync(path));
    return same(resolve(entry)) === same(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  const first = args[0];
  const command = first === '--help' || first === '-h' ? 'help' : first === '--version' ? 'version' : first === '--doctor' ? 'doctor' : first;
  if (command && command !== 'mcp') {
    runCli(command, args.slice(1), {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    })
      .then((code) => {
        process.exitCode = code;
      })
      .catch((err: unknown) => {
        process.stderr.write(`出错了：${describeError(err)}\n`);
        process.exitCode = 1;
      });
  } else {
    runMcp().catch((err: unknown) => {
      process.stderr.write(`[agent-hub] MCP 服务无法启动：${describeError(err)}\n`);
      process.exitCode = 1;
    });
  }
}
