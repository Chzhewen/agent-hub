# 安装与配置

[返回首页](../README.md) · [快速上手](quickstart.md) · [安全说明](../SECURITY.md)

## 维护数据

内置管理员可以在「用户管理」中创建普通账号。每位用户用自己的账号登录，维护自己的主机、连接、技能、知识和设备。建议每台电脑的每种客户端各建一台设备，方便单独撤销。

- **SSH 主机**支持密码或私钥。首次连接前请独立核对目标主机身份。平台和客户端分别记录主机指纹，指纹改变时会拒绝连接。
- **数据库**默认只读。选择连接后点「采集表结构」，即可浏览字段、外键并给表和字段写业务说明。修改结构后重新采集，再让助手调用 `hub_sync`。
- **技能与知识**适合保存常用操作步骤和可查询的参考资料。避免在正文或附件中写入密码。

### 从 DSH 导入

如果 DSH Desktop 与平台服务运行在同一台电脑上，管理员可以在概览页预览并导入已保存的 SSH 主机和数据库连接。导入只复制配置，不会连接目标主机。没有保存的密码需要之后补充。远程服务器建议关闭此功能。

### 导入技能

管理员可在「技能」中点击「导入技能」。导入方式取决于平台设置。

- 关闭服务器文件导入时，点击「选择本机文件夹」，选中一个技能或多个技能的父目录。在浏览器预览后，点击「导入选中项」才会上传。
- 开启服务器文件导入时，扫描的是运行平台服务的电脑。默认目录包括 `~/.agents/skills`、`~/.zcode/skills`、`~/.codex/skills`、`~/.claude/skills`、`~/.dsh/skills` 和 `~/.workbuddy/skills`。

每个技能目录需要 `SKILL.md`。导入时会复制名称、说明、正文以及脚本和参考资料。隐藏文件和 `node_modules` 会跳过。单个附件上限为 2 MB，每个技能最多 500 个附件、合计 4 MB。请在导入前检查附件内容和预览结果。

技能名会规范为小写和连字符。已有同名技能时不会覆盖。源文件和平台副本各自独立，重新导入前请保存平台上的修改。

## 安装插件

### 使用安装 Skill

在「导出与设备」中创建或选择自己的设备，点「安装 / 导出」，点击「下载安装 Skill」。下载的 ZIP 仅用于选定平台和设备。在目标电脑上解压，打开含 `SKILL.md` 的文件夹，确保已安装 Node.js 20 或更新版本。

| 系统 | 启动安装 |
| --- | --- |
| Windows | 双击 `install.cmd` |
| macOS | 打开 `install.command` |
| Linux | 在目录中运行 `sh install.sh` |

也可在该目录运行 `node scripts/install.mjs`，或请本机 Agent 按 `SKILL.md` 完成安装。安装器将程序保存在当前用户的 `~/.agent-hub/installed/<平台>/<设备 ID>/`，备份并更新以下用户级 MCP 配置。已有同名服务指向其他位置时停止。

- ZCode 使用 `~/.zcode/cli/config.json` 的 `mcp.servers`。使用共享 `.agents/mcp.json` 且没有原生服务时请选手动市场安装，避免影响共享配置。
- Codex 使用 `$CODEX_HOME/config.toml`，默认位置为 `~/.codex/config.toml`。
- DSH Desktop 使用 `~/.dsh/profiles/desktop/cordis.patch.yml`。
- WorkBuddy 桌面版在 `~/.workbuddy/mcp.json` 的 `mcpServers` 中注册 `agent-hub`，同步目录为 `~/.workbuddy/skills`。

重启目标客户端并新建会话。自动同步的安装包会验证设备并首次同步，请勿分享或上传安装包。手动绑定的安装包需要该设备的绑定码。安装成功后可删除下载包和解压目录。每台设备只需使用一种安装方式。

### 手动安装插件包

每位用户登录自己的账号，按电脑和平台分别创建设备。安装插件的电脑需要 Node 20 或更高版本，并能访问平台地址。开了自动同步的 ZIP 含设备凭证，请勿共享。

点击「下载插件 ZIP」，在目标电脑上解压到独立文件夹并保留。Windows 在资源管理器中选择「全部提取」，macOS 在 Finder 中双击 ZIP，Linux 使用文件管理器的解压功能。下文的解压根目录指直接包含 `agent-hub/` 子目录的那一层。平台与浏览器都在本机回环地址运行时，也可使用弹窗给出的本机目录。

### ZCode

1. 在「插件市场 → 添加 → 添加插件市场」点「选择目录」，选中直接包含 `marketplace.json` 和 `agent-hub/` 的文件夹。需要粘贴路径时，在解压根目录打开终端，运行 `node agent-hub/dist/server.mjs install-info zcode` 获取本机目录。
2. 在「个人」下找到安装提示中的市场名，点击安装 Agent Hub。远程导出的市场名以设备 ID 的末 8 位区分。
3. 新建任务，发送「列出我的 SSH 主机」。升级插件程序时重新导出并在 ZCode 更新插件。

### Codex

在插件管理里添加包含 `marketplace.json` 的本地目录。没有这个入口时，在解压根目录运行 `node agent-hub/dist/server.mjs install-info codex`，把输出的配置加入当前用户主目录的 `.codex/config.toml`。已有同名条目时更新该条目。

### DSH

在解压根目录运行 `node agent-hub/dist/server.mjs install-info dsh`，把输出追加到当前用户主目录的 `.dsh/profiles/desktop/cordis.patch.yml` 顶层数组，重启 DSH。移动解压目录后需要重新生成配置。

### WorkBuddy 桌面版

在「导出与设备」选择 WorkBuddy，推荐使用「一键安装 Skill」。安装后重启 WorkBuddy，在连接器中查看 `agent-hub`，如有授权提示请核对后确认。新建会话，请它调用 `hub_status` 检查平台和同步状态。

手动安装时，在解压根目录运行 `node agent-hub/dist/server.mjs install-info workbuddy`。将输出中的 `mcpServers.agent-hub` 合并到当前用户的 `~/.workbuddy/mcp.json`，保留已有连接器。文件不存在时可直接保存输出的完整 JSON。请保留解压目录，移动后需要重新生成配置。手动绑定设备请使用对应设备的绑定码。

`install-info` 只输出本机目录或配置片段，不会修改用户设置。

### 同步方式

- **自动同步**会在包内的 `hub.config.json` 中写入设备密钥。插件启动时同步，随后按间隔更新，默认 300 秒。
- **暂不同步**会导出不含同步密钥的包。安装后用该设备的绑定码绑定，之后在启动和手动请求时同步。绑定码应当按密码保管，避免粘贴到公共对话或工单中。

设备凭证可单独重置。怀疑泄露时请立即撤销设备，按[安全说明](../SECURITY.md)处理。删除平台上的设备不会卸载用户电脑中的 MCP 服务。

### 插件命令行

进入含有 `dist/server.mjs` 的插件目录后运行。安装 Skill 的目录在 `~/.agent-hub/installed/<平台>/<设备 ID>/`，手动下载的目录在解压根目录的 `agent-hub/` 中。

```sh
node dist/server.mjs doctor
node dist/server.mjs sync
node dist/server.mjs config set --interval 300 --auto on
```

运行 `node dist/server.mjs --help` 查看绑定和指纹管理命令。绑定码作为命令参数输入时可能留在终端历史中。只有独立确认服务器换钥后才应清理旧指纹。

## MCP 工具

| 工具 | 作用 |
| --- | --- |
| `hub_list` / `hub_get` / `hub_search` | 列出、查看、搜索全部能力 |
| `hub_sync` / `hub_status` | 立即同步、查看同步状态 |
| `hub_bind` / `hub_config` | 用绑定码绑定、调整同步间隔和开关 |
| `ssh_hosts` / `ssh_exec` / `ssh_transfer` | 列主机、执行命令、上传下载文件 |
| `db_list` / `db_schema` / `db_query` / `db_exec` | 列连接、看表结构和业务说明、查询、写入 |

网页上的查询始终只读。`db_exec` 只对开启写入的连接可用。请同时限制数据库账号权限、SSH 账号权限和客户端工具审批范围。

## 远程部署与备份

1. 选择持久化的数据目录，限制服务账号可读写。首次启动前通过进程环境设置独立的 `HUB_ADMIN_PASSWORD`。项目不自动加载 `.env` 文件。
2. 使用同机 HTTPS 反向代理时，保留回环监听，把请求转到 `http://127.0.0.1:5173`，包括 `/api/`。代理应覆盖客户端传来的 `X-Forwarded-For`。使用客户端信任的证书。
3. 将 `HUB_PUBLIC_ENDPOINT` 设为客户端可访问的外部地址，例如 `https://hub.example.org`，设置 `HUB_ALLOW_LOCAL_IMPORT=0`。配置生效后再导出设备包。地址改变后请重新导出和安装。
4. 停止服务后备份完整数据目录，包含数据库、主密钥、设备密钥和 SSH 指纹记录。如果使用环境变量提供主密钥，另行保存该密钥。恢复时使用原来的密钥，先在隔离环境检查登录、连接与同步。

### 环境变量

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HUB_PORT` | `5173` | 页面和接口共用的端口 |
| `HUB_HOST` | `127.0.0.1` | 监听地址 |
| `HUB_DATA_DIR` | `<仓库>/data` | 数据目录 |
| `HUB_ADMIN_USER` / `HUB_ADMIN_PASSWORD` | `admin` / `admin123` | 内置管理员用户名和创建账号时的初始密码。已有账号请在页面中修改密码 |
| `HUB_PUBLIC_ENDPOINT` | `http://127.0.0.1:<端口>` | 插件连接平台用的地址 |
| `HUB_ALLOW_LOCAL_IMPORT` | `1` | 允许管理员扫描服务器文件。设为 `0` 关闭 |
| `HUB_SKILL_ROOTS` | 各平台的默认目录 | 导入技能时默认扫描的目录，多个用 `;` 隔开 |
| `HUB_MASTER_KEY` | 自动生成 | 主密钥（base64url 的 32 字节） |

客户端可用 `HUB_CONFIG` 指定配置文件，`HUB_HOME` 覆盖测试主目录，`HUB_PLATFORM` 指定客户端类型。正常使用无需设置。

## 验证范围

测试包含 PostgreSQL 兼容演示库、SSH 测试服务、MCP 标准输入输出和四种客户端的安装配置。MySQL、Doris 的真实部署、macOS 安装流程及各桌面客户端的版本差异仍需在目标环境验证。
