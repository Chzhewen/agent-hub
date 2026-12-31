# 参与开发

建议先按[快速上手](docs/quickstart.md)验证知识同步。报告问题时请附上操作系统、Node.js 和 pnpm 版本、客户端名称、最小复现步骤和预期结果。涉及凭证或权限的问题请参考[安全说明](SECURITY.md)。

## 本地开发

使用 Node.js 24 和 pnpm 12.3.4。在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

开发页面位于 [127.0.0.1:5173](http://127.0.0.1:5173)，Vite 将 API 请求代理到 8787。开发和单端口启动默认使用同一个数据目录。请用 `HUB_DATA_DIR` 指定独立测试目录，不要连接生产数据。改动插件后需重新构建并导出。

| 目录 | 用途 |
| --- | --- |
| `apps/web` | React 和 Ant Design 管理界面 |
| `apps/server` | Hono API、SQLite 存储和静态页面托管 |
| `packages/shared` | 共享类型与 Zod 校验 |
| `packages/core` | SSH、数据库、凭证、同步和导出 |
| `packages/plugin` | MCP 服务、命令行和安装器 |

## 可选的数据库测试

开发数据库功能时，可在另一个终端运行 `node scripts/demo-pg.mjs`。在「数据库」中添加 PostgreSQL 连接，主机填 `127.0.0.1`，端口填 `54329`，数据库和用户名都填 `postgres`，密码留空。执行 `SELECT count(*) FROM orders` 应返回 4。数据由脚本生成，按 Ctrl+C 停止后清空。

## 提交前

```sh
pnpm typecheck
pnpm build
pnpm test
git diff --cached --check
git diff --cached --stat
```

使用 `pnpm test:watch` 可在修改时持续运行测试。新增行为请在对应包的 `test/` 目录补充测试，跨包场景可参考 [MCP 端到端测试](apps/server/test/plugin.e2e.test.ts)。

每次 PR 尽量只解决一个问题，说明改动目的、验证方式和未验证的平台。只暂存相关源码、文档和必要的依赖变更。请勿上传真实配置、运行数据、设备安装包、依赖目录或构建产物。
