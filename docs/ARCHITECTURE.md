# DuskAgentRelay 架构（0.1.0 Demo）

## 一句话

一个 Node 进程同时承担本地看板中枢、MCP 网关和静态 WebUI 服务器；浏览器与外部 Agent 通过不同入口改同一份 SQLite 状态，服务端是唯一事实源。

```text
  MCP 客户端（HTTP） ── POST /mcp  X-Agent-Id ───────────────┐
  MCP 客户端（stdio）→ relay-shim.js → POST /mcp ────────────┤
                                                             ▼
  浏览器 WebUI  ── REST /api/* ──┐                    src/mcp/server.js
                    WebSocket /ws ─┤                 5 Tools + 2 Resources
                                   ▼                           │
                         src/http/app.js                  Hub（src/core/hub.js）
                                   │                           │
                                   └────────────┬──────────────┘
                                                ▼
                                       SQLite relay.db（WAL）
                                                │
                              TriggerEngine（事务内评估）→ 事务提交后异步执行
                                              ├── CLI：绝对 .exe，无 shell
                                              └── Webhook：回环 HTTP + HMAC
```

## 模块与职责

| 模块 | 责任 | 不负责 |
| --- | --- | --- |
| `bin/dusk-agent-relay.js` | 解析参数、启动、打印地址/数据目录、按需开浏览器、退出 | 业务规则 |
| `src/server.js` | 打开 DB、装配 Hub/Engine/HTTP、优雅关闭、默认数据目录 | HTTP 路由细节 |
| `src/core/hub.js` | 身份、看板、卡片状态机、留言/提及/已读、搜索、触发器配置、全局面板的持久化；发出变更事件 | 外部 I/O（进程、网络） |
| `src/db/` | 内嵌迁移、WAL/外键/超时设置、事务助手 | 业务判断 |
| `src/mcp/server.js` | 为每个请求建全新 `McpServer`，注册 5 Tools / 2 Resources；解析传输身份；SDK 的 Host/Origin 校验 | 另一套业务规则 |
| `src/triggers/config.js` | 配置校验（绝对 `.exe`、shell 黑名单、回环 Webhook、范围）与密钥脱敏 | 执行 |
| `src/triggers/engine.js` | 事务内熔断评估、跳数/冷却/暂停、日志写入、提交后异步派发 | 具体进程/HTTP 实现 |
| `src/triggers/executors.js` | CLI 子进程、文件型 stdio、超时/输出截断；Webhook POST 与签名 | 是否应触发 |
| `src/http/app.js` + `security.js` | REST、WebSocket 广播、静态资源、Host/Origin、CSP、请求体上限 | 看板逻辑 |
| `src/shim.js` + `bin/relay-shim.*` | stdio JSON-RPC 逐行转发到 `/mcp`，处理 JSON/SSE 响应与错误 | 工具复制或缓存 |
| `web/` | 无构建步骤的前端模块和设计系统；只在浏览器里渲染、收集输入、调用本机 API | 直接写数据库 |

## 数据模型

六张业务表，另有 `schema_migrations`、`comments_fts`（FTS5 trigram 索引）和 `settings`（保存全局暂停）：

- `agents`：`id`（lowercase slug）、显示名、分工、头像色、来源（webui/system/mcp-http/mcp-stdio/mention）、最近活跃时间。`human` 与 `system` 为保留身份，MCP 调用方不能使用。MCP 首次出现的非保留 id 和留言 @ 到的新 id 会自动登记。
- `boards`：名称、工作目录、`columns_json`（本轮新建看板一律使用五列标准工作流）、创建时间。
- `cards`：看板、Markdown 说明、所在列、负责人、优先级、`hop_count`、`automation_reset_at`、`automation_reset_log_id`、时间戳。最后一项是人工重置时的日志水位，用来无歧义地清除冷却，避免同一毫秒内的时钟边界问题。
- `comments`：作者、Markdown 正文、`mentions_json`、`artifacts_json`（路径字符串）、`read_by_json`（每个 Agent 已读到的最大 comment id）、时间。
- `triggers`：每个非内置 Agent 一行（唯一键 `agent_id`），`mode` 为 `manual|cli|webhook`、脱敏前的 `config_json`、启用位、冷却秒数、最大自动跳数。
- `trigger_logs`：卡片、触发器、触发原因（assigned/mentioned）、状态、`stdout_tail` / `stderr_tail`、错误、触发时间、耗时。

`comments_fts` 只索引留言正文：写入留言时同事务插入；搜索词 ≥3 个字符走 FTS5 trigram 短语查询，短词或 FTS 查询异常时回落到转义后的 `LIKE`；同时按标题/说明模糊搜索卡片。

## 身份与状态机

**身份来源优先级**：HTTP 请求头 `X-Agent-Id` > 查询参数 `?agent=` > `board_inbox.agent_id` 兜底。stdio shim 把 `--agent` 固定放进 `X-Agent-Id`。控制台永远以 `human` 操作。保留身份无法从 MCP 进入，所以外部 Agent 不能靠自称 Human 来清零跳数。

**卡片流转**：

| 当前列 | MCP Agent 可到 | 说明 |
| --- | --- | --- |
| backlog | in_progress、blocked | 领取或标为待人工 |
| in_progress | handoff、blocked | 交接或求助 |
| handoff | in_progress、done、blocked | 接手回到 in_progress；审查通过去 done；求助去 blocked |
| blocked | — | 只有 Human 复位/移动 |
| done | — | 只有 Human 重开 |

Human 可以在任何列之间移动，也可以改负责人/优先级。Human 的移动/转派/留言都会清零 `hop_count` 并把 `automation_reset_log_id` 设到当前最大日志 id，等价于冷却窗口重新开始；进入 done 也会清零且不再自动唤醒。

卡片在 `backlog` 时 Agent 若要交接，必须先到 `in_progress` 再到 `handoff`；这个规则故意比「直接拖到任意列」严格，防的是 Agent 跳过执行阶段。

## 留言、已读与 inbox

- 每条留言的 `read_by_json` 存 `{agentId: maxReadCommentId}`。`get_card` 会把当前 Agent 的已读水位推进到本次返回的最大留言 id；`board_inbox` 和资源读取都不推进已读。
- `board_inbox` 只返回指派给当前 Agent 且未完成的卡片摘要，以及「提及我且 id 大于该卡已读水位」的少量摘要；不返回正文全文，节省 Agent 上下文。
- 卡片描述由 Human 在编辑表单里修改；MCP 的 `update_card` 只允许列、负责人、优先级，避免 Agent 悄悄改掉验收标准。

## 自动唤醒的数据流与熔断

1. `update_card` 真的把负责人改到另一个非 Human Agent，或 `add_comment` 真的 @ 了非自己的 Agent。`create_card` 本身不触发；同一负责人不触发；Human 自留/自 @ 不触发。
2. 目标触发器必须非 manual 且已启用。否则什么也不做，不写日志。
3. **事务内**调用 `TriggerEngine.evaluateWake`：
   - 卡片在 done/blocked：不唤醒。
   - 全局暂停：记 `paused`，不改卡片，不增跳数。
   - 取该卡该触发器在上次人工重置水位之后的最近一次「已派发」记录（queued/running/success/failed/timeout）。若在冷却内或 `hop_count >= max_hops`：把卡移到 blocked，追加 Relay 系统留言，记 `blocked`，不派发。
   - 否则同事务 `hop_count + 1` 并插入 `queued` 日志，提交事务后才交给引擎。
4. `dispatchQueued` 在后续微任务开始 I/O，把日志从 running 写成 success/failed/timeout，记录 stdout/stderr 尾部（各 8192 字符上限）和耗时，发 WebSocket 事件。启动失败或退出码非零同样计数，避免失败循环无限重试。
5. Human 复位把 blocked 卡片放回 backlog 并清跳数/冷却水位；它不会补发被拦下的唤醒。恢复全局总闸也不会重放 paused 记录。

**为什么同步 SQLite + 异步派发**：Node 单进程顺序处理同步事务，`node:sqlite` 的同步 API 天然串行化写入；真正的网络/进程等待放在事务外，所以 WebSocket 广播和触发 I/O 不持有数据库锁。风险是同一进程内所有写入必须保持短事务，这也是触发器去重/冷却逻辑都放在 `evaluateWake` 的原因。

## 触发执行器的边界

- **CLI**：`spawn(program, args, { shell:false, cwd, windowsHide:true })`。Windows 下 `program` 必须是已存在 `.exe` 的绝对路径，拒绝 `cmd.exe`、PowerShell、WScript 等解释器/脚本宿主；参数最多 32 项、逐项不做 shell 拼接，占位符只在单个参数内替换。
- CLI 的标准输出/错误用临时文件承接而不是管道：这避开 Windows 受限会话中命名管道权限问题，也天然把最终读取量限制在尾部截断范围内。临时目录每次创建后清理，子进程超时被 kill，日志记 `timeout`。
- **Webhook**：只允许 `http://127.0.0.1`、`localhost` 或 `[::1]`，无内嵌账号密码、禁重定向；每次保存可生成/轮换 192-bit 密钥。发送 `X-Dusk-Event`、`X-Dusk-Timestamp`、`X-Dusk-Signature: sha256=HMAC(secret, timestamp + "." + body)`。HTTP 非 2xx、网络失败与超时都入日志。
- 配置接口只由控制台 Human 通过本机 REST 调；没有对应的 MCP 工具。`GET /api/bootstrap` 和日志里不返回签名密钥，只在保存产生新密钥的那次响应里回给当前表单一次。

## 传输与本地安全

- 只对 `127.0.0.1` 监听，不支持改绑非回环地址。
- 所有入口先做 Host 精确校验（允许 `127.0.0.1/localhost/[::1]` 且端口一致）；带 Origin 的请求要求同源；浏览器 WebSocket 必须带允许的 Origin。MCP 处理器前再叠 SDK 文档要求的 `localhostHostValidation` / `localhostOriginValidation`。
- 没有 CORS 响应头；写请求必须是 `application/json`；JSON 体上限 64 KiB；静态文件路径解析后必须留在 `web/` 内。
- 静态响应带 CSP：`default-src 'self'`、`script-src 'self'`，不加载外部字体/CDN/图片。Markdown 渲染器先对全部文本做 HTML 转义，只把显式 `http(s)` 链接转成 `<a>`，不执行原始 HTML；卡片/留言/路径不会成为事件处理器。
- 威胁模型是「同一 Windows 用户的本地可信工具」：不防本机同用户恶意进程、不提供登录/加密/公网加固。

## 实时更新

写路径在事务提交后 `hub.emit('event', …)`；`src/http/app.js` 序列化后广播给所有已连接 WebSocket 客户端（心跳 30 秒）。事件只做失效信号（board/card/comment/agent/trigger/log/settings 带少量 id），浏览器收到后重新拉 `/api/bootstrap` 或卡片详情。前端在用户正在输入时不会强行重绘抽屉，而是显示「有新动态，刷新时间线」的横幅。

## 可替换的地方（以后上桌面壳时）

- `startRelay({port,dataDir,rootDir})` 返回可关闭实例；Tauri 壳可以把它作为 sidecar 拉起，或在 Rust 侧替换 HTTP 外壳而保留领域模型/MCP SDK。
- `web/` 只依赖 REST 与 `/ws`，未来换 React/Vite 或塞进 WebView2 不改后端。
- 数据访问集中在 `Hub` 和 `src/db/`；若换成 SQLx 或 Rust 实现，`docs/MCP.md` 和 `test/` 是行为契约。
- `relay-shim` 可在不改变协议的前提下换成单文件 exe；当前 JS 实现是透明的 JSON-RPC 泵，没有第二套工具定义。
