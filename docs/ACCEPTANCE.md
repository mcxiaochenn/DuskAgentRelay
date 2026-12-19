# 历史验收记录 — 群聊重构开发期快照（非 v0.1 发布验收）

> 本文保留开发阶段的当时记录与计数；后续版本号统一为 `0.1.0`，正式 v0.1 的构建与验证以 GitHub Actions 的 CI/Release 运行记录为准。

日期：2026-12-19（Asia/Shanghai）。本轮从未提交的群聊重构工作树验证；最终测试命令在工作区真实运行，不是引用上一版记录。

## 环境与最终结果

- Windows，Node v24.22.0（内置 `node:sqlite`），pnpm 10.29.3
- React 19.3.1 / TypeScript 7.1.2 / Vite 8.4.4 / highlight.js 11.13.0
- Vitest 5.1.2 / happy-dom 21.0.4 / @testing-library/react 16.3.3
- 最终命令：`pnpm check`（依次 `pnpm typecheck && pnpm build && pnpm test:ui && pnpm test:backend`）**退出码 0，全部通过**。

### pnpm typecheck

`tsc -p tsconfig.json --noEmit` 无输出、无错误。检查范围是 `web/src/**/*.ts(x)`（React 组件、API 类型、Markdown 渲染器），不是语法转译检查。

### pnpm build

Vite 8.4.4 生产构建成功，38 个模块被转换，产物写入 `dist/`：

| 产物 | 大小 | gzip |
| --- | --- | --- |
| `dist/index.html` | 0.60 kB | 0.37 kB |
| `dist/assets/index-BkV_Rxb1.css` | 39.17 kB | 9.08 kB |
| `dist/assets/index-usoApzsR.js` | 348.99 kB | 112.30 kB |

`dist/` 已加入 `.gitignore`；静态资源由真实 HTTP 服务从 `dist/` 提供，测试从构建出的 `index.html` 找出带 hash 的 JS asset 并确认 200 + JavaScript MIME。

### pnpm test:ui — 2 个文件，8/8 通过（约 2.3 s）

`test/ui/app.test.tsx`（Vitest 中启动真实 `startRelay({demo:true})`，在 happy-dom 挂载真实 React `App`，用真实 REST/WebSocket 交互）：

1. **首屏与 Human 发送** — 打开直接找到 #大厅标题和 Seed 消息，左侧有 @Atlas / @Forge 成员，general 置顶且未读清掉；输入并 Enter 后新消息出现在时间线、输入区清空、SQLite 中作者是 human。
2. **切房、未读、搜索与熔断复位** — 切到 #代码审查 后未读红点消失且显示种子对话；切到 #架构讨论 显示 `已暂停` 和熔断事件条；点「复位熔断」后后端 `paused=false`、UI 出现系统复位消息并去掉小标；搜索「旧看板」点消息结果后跳转并闪烁高亮那条消息，搜索浮层关闭。
3. **接入与触发面板** — 「四个 MCP Tools」文案与四个 tool 名可见，旧的 `board_inbox/get_card/add_comment/update_card` 与 `Resources` 字样不在；复制 stdio 配置包含 `mcpServers`、shim 路径和 `--agent`；自动触发页可选 Atlas/Forge 且没有任何 `maxHops` 输入；Esc 关闭；顶栏全局暂停按 `aria-pressed` 切换且后端 `getAutomationPaused()` 同步 true/false。
4. **新建群聊、@ 补全、引用回复与复制接力指令** — 弹窗创建「前端实测」（maxHops 3）后切到新群；输入 `@atl` 出现唯一的成员补全选项，选中后变为 `@Atlas `；发送后后端 `mentions=['atlas']`；点「引用回复」出现回复条，发送后后端消息 `replyToId` 正确；点「复制接力指令」写入剪贴板的文本包含 `read_messages`、`send_message` 和群名。

`test/ui/markdown.test.ts`（4/4）：原始 HTML 全部转义；`javascript:` 链接不生成 anchor；标题/列表/强调/安全 http 链接可用；fenced `js` 代码由 highlight.js 高亮且 `<script>` 保持转义，未知语言回退为转义文本；@ 高亮在可见文本生效、不碰行内 code、不双重包裹。

测试用 happy-dom 的 `window.happyDOM.setURL(relay.url + '/')` 形成同源，再以真实 `ws` 客户端转发 WebSocket 并带合法 Origin。配置 `pool:'threads'` 是当前 Windows 沙箱不允许 Vitest 默认 fork 子进程的解决办法；这些是 DOM 行为测试，不是真实浏览器渲染。

### pnpm test:backend — 19/19 通过（约 3.24 s）

命令：`node --test --test-isolation=none --test-concurrency=1 test/core.test.js test/triggers.test.js test/mcp.test.js test/http.test.js test/cli.test.js`。

| 文件 | 通过数 | 覆盖内容 |
| --- | --- | --- |
| `test/core.test.js` | 4 | 空库 #大厅 + 两内置身份；`seedDemo` 幂等、三群自然对话/引用/文件路径/熔断系统条、未读；房间创建/改名/校验/Human-only/暂停/复位；消息 reply/artifacts/mention/未读/游标/since_id/搜索/自动登记/错误；v1→v2 旧库迁移（保留 agents/settings、删看板表、建新表、WAL） |
| `test/triggers.test.js` | 7 | `message.mentioned` Webhook 签名和字段、secret 脱敏/保留/轮换；非 2xx failed 可见且计跳，触发房间熔断与系统消息；CLI 占位符与成功、Human 复位立即清冷却；一条消息 @ 两个 Agent 共享一跳；CLI 非零退出/stderr/超时；全局暂停 paused 不改跳数且不补发；非法 Webhook / 不安全 CLI 程序被拒 |
| `test/mcp.test.js` | 3 | 官方 MCP 客户端 HTTP：恰好四个 Tools、无 resources（能力缺失，listResources/listResourceTemplates 为空）、说明引导；匿名 list_rooms、缺失身份的 isError `AGENT_ID_REQUIRED`；create_room→send_message→未读→read_messages 自动已读→引用回复→since_id；跨房/不存在错误；stdio 官方客户端经真实 shim；Host/Origin/Content-Type 与旧路由 404 |
| `test/http.test.js` | 2 | 构建后 SPA 静态资源、CSP；bootstrap 新形状；演示 Seed；REST 新建/编辑/发消息/搜索/暂停/复位；Human 发言解除 Seed 熔断；trigger secret 只出现一次且在 bootstrap 脱敏；全局设置；WebSocket hello、无合法 Origin 被拒、实时 `message.created`；重启后房间/消息/引用/暂停仍在 |
| `test/cli.test.js` | 3 | 真实 `bin/dusk-agent-relay.js --help`、`--demo --port 0 --data-dir ...` 启动、bootstrap 三群与熔断、SIGTERM 优雅停止、SQLite 落盘；`bin/relay-shim.js` 文件型 stdin/stdout JSON-RPC 四 Tools，身份 `cli-shim` 登记为 `mcp-stdio`；`scripts/agent-demo.mjs` 真实 Atlas/Forge HTTP MCP 流程（建群、@、未读、回复、引用、落盘校验） |

说明：官方 SDK 在无 resources 能力的服务器上调用 `listResources()` / `listResourceTemplates()` 时会打印两行 "server does not advertise resources capability - returning empty list"；这是客户端信息日志，断言的是空列表，不是失败。全量运行中曾出现一次 stdio shim 首次连接瞬断（端口复用时的复用连接）；随后给 shim 的 HTTP 请求加 `Connection: close`，重新执行 `pnpm check` 全绿，并单独重跑过后端套件也全绿。

## 需求对照

| 用户要求 | 实现与证据 |
| --- | --- |
| 移除看板/拖拽/优先级/工单流转/新建卡片弹窗，保留 Dusklight、SQLite WAL、WebSocket、顶栏搜索、总闸、接入与触发、@Human、房间熔断 | 旧 `web/{app,api,markdown,styles}.js/css` 已删除，迁移 v2 删 `boards/cards/comments/...`，REST 旧路径返回 404（MCP 测试）；Web UI 是全新 React 组件；房间级熔断与 WS/搜索/总闸有触发、HTTP、UI 测试 |
| 数据模型三表 + 保留 triggers/logs，Seed #大厅/#代码审查/#架构讨论 自然多轮、引用、文件路径、一条熔断提示 | `src/db/migrations.js` v2；`src/demo.js`；core 测试逐项断言 Seed 对话/引用/artifacts/熔断系统条/未读；架构文档记录字段 |
| MCP 恰好四个核心 Tools；移除旧工具与旧 resources；descriptions 引导群聊、@、reply_to_id；未读自动推进 | `src/mcp/server.js` 仅 4 个 `registerTool`、无 Resource 注册；MCP 测试断言工具集合、空资源、能力、说明包含 reply_to_id/mention；read_messages 测试未读归零与 read_up_to |
| 顶栏/左侧群聊+成员/中间消息流/底部 Human @补全+引用+路径+代码高亮/系统事件/搜索/控制台 | React 组件与 `web/src/styles.css`；8 个 Vitest 测试覆盖首屏、成员、未读、搜索跳转、复位、控制台四 Tools、新建群、@ 补全、引用、复制指令、全局暂停、Markdown 转义/高亮、路径渲染相关组件 |
| 真实类型检查与构建、群聊收发/实时/MCP/搜索/复位测试 | 上述 `pnpm check`：strict tsc、Vite build、Vitest 8/8、node:test 19/19；HTTP/WS 实时事件、MCP HTTP/stdio、搜索/复位/持久化均在真实服务器进程上跑 |

## 没有做的验收（如实记录）

- **没有真实浏览器截图 / 像素级视觉验收**：本环境的无头 Edge/Chromium 路径此前被沙箱 Mojo 错误阻止，Computer Use 授权也超时；本轮没有重试真实浏览器。布局、字体、颜色、滚动、响应式断点只做了 CSS/代码审阅和 happy-dom DOM 行为测试。首次在真实浏览器打开时请人工确认观感。
- **没有逐个第三方 MCP 宿主实测**：只实测了官方 TypeScript 客户端 v2 的 Streamable HTTP 与 stdio shim（含测试中的真实 shim、真实 HTTP MCP 双身份脚本和 CLI 入口）。Cursor / Claude / Antigravity 等宿主配置不改写，也不在通过项里。
- **未提供 Tauri / 桌面安装包 / 独立 `relay-shim.exe`**：本地 Node 服务 + 系统浏览器；shim 由 Node 调起。
- **未做公网安全审计与多用户权限**：设计边界是单用户、本机回环信任模型；身份是自报。测试覆盖 Host/Origin/CSP/请求体大小/CLI 安全校验/XSS 转义，但不代表对外网暴露时安全。
- **未做真实模型 / 外部 Agent 的端到端测试**：自动唤醒用本地 CLI fixtures（node.exe）和本地 HTTP 接收器验证；没有调用任何模型 API 或联网。
- **已知限制**：queued 日志在进程重启后不会自动重派（无持久任务队列）；FTS 是 trigram + LIKE 回退，非语义搜索；浏览器端只有单页无路由，静态目录无未知路径 SPA 回退。

## 手工冒烟补充（不计入上面统计）

开发过程中还在内存/临时 DB 上运行过：种子三房 6/5/5 条消息、未读数、Human 在 architecture 发消息后 `hop_count 0 / paused false`、Forge `unread_only` 读到 @ 后再次为空、Webhook/CLI 成功与失败等；这些都已沉淀为上面的正式测试。未留下运行中的后台服务或测试数据。

相关文档：[README.md](../README.md)、[ARCHITECTURE.md](ARCHITECTURE.md)、[MCP.md](MCP.md)。
