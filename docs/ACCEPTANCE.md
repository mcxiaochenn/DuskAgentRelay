# 验收记录

日期：2026-12-19（Asia/Shanghai）

环境：Windows 11，Node v24.22.0，pnpm 10.29.3，Git 2.51.0。MCP Server/Node 适配器 2.6.0 / 2.1.3，MCP Client 2.6.0，happy-dom 21.0.4。仓库初始没有历史提交；数据目录与 `.data/` 均是运行时生成物，不入库。

## 自动门禁

```powershell
pnpm test
```

2026-12-19 13:24 的完整结果：**20 tests / 20 pass / 0 fail**，用时 7.88 秒。没有联网、模型调用或外部 Agent 依赖。

| 测试文件 | 项 | 实际覆盖 |
| --- | ---: | --- |
| `test/core.test.js` | 3 | 建卡/编辑/状态机/非法流转被拒；留言、未读 @、`get_card` 推进已读；FTS5 中文与短词回落搜索；新身份自动登记；Human 复位与系统留言 |
| `test/triggers.test.js` | 7 | Webhook 原始请求体 HMAC 验签、成功日志、HTTP 500 失败日志；冷却/跳数到顶转 blocked + 系统留言；Human 复位立即清跳数与冷却（同一时钟瞬间）；全局暂停记 paused 且不改列不增跳、恢复不补发；CLI 文件型 stdio 成功/非零退出/超时；非回环 URL 与 `cmd.exe` 解释器拒绝 |
| `test/mcp.test.js` | 3 | 官方 MCP Client 走 HTTP：恰好 5 个 Tools、summary 资源与卡片模板、身份、无身份报错、create/update/comment/get/done、已读未读变化；官方 Client 接真实 shim：5 Tools、Resources、身份为 `mcp-stdio`；Host/Origin 403、非 JSON 415、坏 JSON 400、MCP 恶意来源 403 |
| `test/http.test.js` | 3 | 静态页面 CSP、静态文件边界；bootstrap/建板/建卡/流转/批示/搜索/改 Agent/触发器脱敏/全局暂停/reset 409；WebSocket 连接与事件广播、无 Origin 的 WS 被拒；整库关闭再打开数据仍在；错误结构 |
| `test/cli.test.js` | 3 | `--help`；真实启动器 `--demo --port 0 --data-dir …` 后 `/api/health`、bootstrap 5 张示例卡、DB 落盘；真实 `bin/relay-shim.js` 文件型 stdin/stdout 收到 initialize/list/tools/call 三个 id 应答并登记 `mcp-stdio`；`scripts/agent-demo.mjs` 用两个 HTTP MCP 身份完成一次交接并停在 done |
| `test/ui.test.js` | 1 | happy-dom 执行真实 `web/app.js`，连真实本地 HTTP + WebSocket：首屏 5 列/5 卡、未读连接灯、表单新建卡、Markdown 安全转义、Human 批示/@/文件路径、流转换列/改负责人、另一 Agent 留言实时刷新卡片、搜索跳卡、接入配置按 Agent 变化、非法 Webhook 被表单显示、切 Manual 保存、日志空态、暂停/恢复、新建空板、切回、带 blocked 的卡片复位 |

## 关键行为证据

- **真实协议，不是只测内部函数**：`test/mcp.test.js` 使用官方 `@modelcontextprotocol/client`；HTTP 和 stdio 都经过真实的 `createMcpHandler` + `toNodeHandler`。`test/cli.test.js` 又从真实 shim 进程入口验证了同一条路径。
- **双身份接力**：`scripts/agent-demo.mjs` 分别使用 `atlas`、`forge` 的 HTTP MCP 连接，真实调用 `create_card → get_card → add_comment → update_card`；最终核对 done、负责人 forge、Atlas 的 @forge 留言和 Forge 的收尾留言。
- **熔断不会静默**：冷却/上限拦截生成 blocked 日志 + 系统留言 + 卡片进入 blocked；Webhook 非 2xx 记 failed 并保留响应摘要；CLI 非零退出/超时保留 stdout/stderr 尾部和错误文本；全局暂停有独立 paused 状态。
- **人工动作的语义**：Human 换列/改负责人/留言清零跳数并重置冷却日志水位；复位只允许 blocked，会移回 backlog 并追加 Relay 系统留言。测试覆盖同一时间戳下复位后可以重新唤醒。
- **边界**：整个服务未绑定非回环地址；Host/Origin、WebSocket Origin、CSP、请求尺寸/类型、Markdown 安全、触发器配置 shell 边界均有断言。

## 本轮没有在真机上验收的部分

1. **真实浏览器像素与手工点击未验收**。本会话的无头 Edge/Chromium 渲染进程被当前 Windows 沙箱的命名管道/Mojo 权限限制（进程日志 `FATAL platform_channel.cc:183`），Computer Use 对 Microsoft Edge 的访问授权请求超时；因此没有真实浏览器截图，也没有声称已完成像素级/跨浏览器目测。UI 已由 happy-dom 执行完整前端模块和真实 API/WS 流程验证，CSS 与布局仍需用户第一次在浏览器打开时看一眼。
2. **`--open` 的自动拉起默认浏览器**未在真实桌面会话中验证。`--demo` 启动、端口/数据目录、页面资源与健康检查已验证。
3. **具体第三方宿主**（Antigravity、Claude Desktop/Code、Cursor、DeepSeek Harness 的 `dsh-webhook` 规则）未逐客户端接入实测。已验证的是官方 TypeScript MCP SDK v2 的 Streamable HTTP 与 stdio 行为、生成的标准 stdio 配置和通用本机 Webhook 合约。
4. **Windows 交互式 Ctrl+C** 的优雅退出没有自动化模拟。`test/cli.test.js` 用 `child.kill('SIGTERM')` 停止时进程在 Windows 上以信号终止（退出码为 null）；启动器里的 SIGINT/SIGTERM 收尾代码和持久化存在性已写，真实控制台按 Ctrl+C 的体验需要首次手动确认。
5. **Tauri/MSI/EXE、独立 relay-shim.exe、托盘、自启**按本轮范围刻意未做，详见 README 的 Demo 边界。

## 交付位置

- 项目仓库根：`C:\Users\mcxiaochen\DSH\projects\dusk-agent-relay`
- 原始构想存档：`docs/reference/mcp-windows-agent.html`
- 原始文件未被修改；所有实现与文档均为本次新建。
- 默认数据目录：`%LOCALAPPDATA%\DuskAgentRelay\relay.db`（测试使用临时 `.data/` 目录并清理；运行数据不入库）。
