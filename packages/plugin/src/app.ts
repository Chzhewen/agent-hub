/**
 * 插件的应用层：管理运行时（按配置创建、绑定、启动）和 MCP 服务的组装。
 * 入口判断和命令行在 main.ts / cli.ts。
 */
import { CORE_VERSION, indexViewOf, instructionsMarkdown } from '@hub/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { PluginConfig, SyncBundle } from '@hub/shared';
import { activateConfig, configFromBindCode, homeDir, installedDevice, loadConfig, saveUserConfig } from './config.ts';
import { describeError } from './format.ts';
import { HubRuntime, type SyncOutcome } from './runtime.ts';
import { registerHubTools } from './tools.ts';

export const UNBOUND_MESSAGE = '插件还没有绑定平台。请用户在平台的「导出与设备」页面新建设备、复制绑定码，然后调用 hub_bind 完成绑定。';

/** 诊断信息走标准错误：标准输出被 MCP 协议占用。 */
export function log(message: string): void {
  process.stderr.write(`[agent-hub] ${message}\n`);
}

export class PluginMain {
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private current: HubRuntime | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env, home?: string) {
    this.env = env;
    this.home = home ?? homeDir(env);
  }

  /** 已创建的直接返回；否则按配置文件创建并开始定时同步。没有配置时抛错，信息是给模型看的。 */
  runtime(): HubRuntime {
    if (this.current) return this.current;
    const config = loadConfig(this.env, this.home);
    if (!config) throw new Error(UNBOUND_MESSAGE);
    this.current = this.create(config);
    return this.current;
  }

  /** 启动时做一次同步，最多等几秒；拿不到就先用缓存。 */
  async startup(): Promise<{ runtime: HubRuntime | null; outcome: SyncOutcome | null; error: string | null }> {
    let rt: HubRuntime;
    try {
      rt = this.runtime();
    } catch (err) {
      return { runtime: null, outcome: null, error: describeError(err) };
    }
    return { runtime: rt, outcome: await rt.init(), error: null };
  }

  /** 已经绑定过就不重复绑定，直接返回现有运行时。 */
  async bind(code: string, platform: PluginConfig['platform'] | null): Promise<HubRuntime> {
    try {
      return this.runtime();
    } catch {
      // 没有可用的配置才继续绑定
    }
    const base = configFromBindCode(code, this.env, this.home);
    const installed = installedDevice();
    if (installed && installed.deviceId !== base.deviceId) throw new Error('绑定码与已安装设备不匹配');
    const config = await activateConfig({ ...base, platform: installed?.platform ?? platform ?? base.platform }, this.home);
    const path = saveUserConfig(config, this.home);
    log(`已绑定设备 ${config.deviceId}，配置写入 ${path}`);
    this.current = this.create(config);
    return this.current;
  }

  private create(config: PluginConfig): HubRuntime {
    const rt = new HubRuntime(config, this.home);
    rt.startAutoSync();
    return rt;
  }
}

/** MCP 服务模式：连上 stdio 传输后再在后台做首次同步，initialize 不必等网络。 */
export async function runMcp(env: NodeJS.ProcessEnv = process.env, home?: string): Promise<void> {
  const main = new PluginMain(env, home);
  let cached: SyncBundle | null = null;
  let platform = '';
  try {
    const rt = main.runtime();
    cached = rt.current;
    platform = rt.config.platform;
  } catch {
    // 未绑定：工具会返回说明，引导用户去平台拿绑定码
  }
  const server = new McpServer(
    { name: 'agent-hub', version: CORE_VERSION },
    { instructions: instructionsMarkdown(cached ? indexViewOf(cached, platform) : null) },
  );
  registerHubTools(server, {
    runtime: async () => main.runtime(),
    bind: (code, target) => main.bind(code, target),
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`agent-hub ${CORE_VERSION} 已启动（${cached ? `缓存版本 ${cached.v}` : '本机暂无缓存'}）`);
  const started = await main.startup();
  if (started.error) log(started.error);
  else if (started.outcome) log(started.outcome.message);
  if (started.runtime?.snapshot.lastError) log(`同步异常：${started.runtime.snapshot.lastError}`);
}
