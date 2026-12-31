# 第一次使用 Agent Hub

本教程在同一台电脑上启动平台和临时数据库。前两步只需要浏览器和终端，接入 AI 客户端是可选的。

## 1. 运行平台

先按 [README 的本机启动步骤](../README.md#本机启动)安装依赖、构建并启动。保持这个终端运行，在浏览器中登录并修改初始密码。

## 2. 查询四笔演示订单

在项目根目录打开第二个终端，运行内存版 PostgreSQL 演示服务。

```sh
node scripts/demo-pg.mjs
```

看到「演示数据库已启动」后，在网页的「数据库」中点「添加连接」。

| 字段 | 填写内容 |
| --- | --- |
| 连接名 | `demo-orders` |
| 引擎 | PostgreSQL |
| 主机和端口 | `127.0.0.1` 和 `54329` |
| 数据库和用户名 | 两项都填 `postgres` |
| 密码 | 留空，演示服务不校验密码 |
| 写入和 SSL | 保持关闭 |

保存后点「测试连接」。点击连接名，选择「采集表结构」。在 `public` 下可以找到 `users`、`orders` 和 `order_items`。查看 `orders.status` 的注释，再到「只读查询」中粘贴下面的 SQL，点「执行」。

```sql
SELECT status, COUNT(*) AS total
FROM orders
GROUP BY status
ORDER BY status
```

预期会得到三行结果。

| status | total |
| --- | ---: |
| cancelled | 1 |
| paid | 2 |
| pending | 1 |

## 3. 让助手复查结果

按[接入第一个客户端](../README.md#接入第一个客户端)创建自动同步设备并安装。请在同一台电脑上新建会话，发送下面的请求。

> 调用 hub_status 检查同步，用 db_list 找到 demo-orders。先用 db_schema 查看 orders 的字段和状态含义，再用 db_query 按状态统计订单数。只读查询，给出中文状态、数量和实际 SQL。

如果连接刚刚才创建，请先调用 `hub_sync`。如果网页成功但助手连接失败，请确认 MCP 进程和演示库运行在同一台电脑、同一网络环境中。

## 4. 结束演示

在网页中删除 `demo-orders` 连接。若只是试用，可撤销演示设备并清理本机安装内容。在两个终端分别按 Ctrl+C。演示库一停，订单数据就会消失。平台账号和未删除的配置保留在数据目录里。

## 常见问题

- **5173 被占用**。在启动平台的终端中，PowerShell 先运行 `$env:HUB_PORT='5180'`，macOS 或 Linux 先运行 `export HUB_PORT=5180`。再运行 `pnpm start`，访问对应端口。
- **54329 被占用**。改用 `node scripts/demo-pg.mjs 54330`，连接端口也改为 `54330`。
- **找不到页面或无法导出**。确认在仓库根目录完成了 `pnpm build`，然后重启服务。
- **插件市场里没有 Agent Hub**。安装 Skill 使用 MCP 注册。查看[各客户端配置位置](guide.md#使用安装-skill)，确认客户端已重启并允许连接。
