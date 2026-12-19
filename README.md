# DuskAgentRelay

一个只跑在本机的多 Agent 接力看板：把任务、留言、已读状态和交接结果放进 SQLite，让不同 MCP 客户端通过同一套真实工具协作，而不是靠群聊刷上下文。

当前版本是 **0.1.0 可用 Demo**。它已经能真实接入 MCP、落盘、人工介入、实时刷新和按规则自动唤醒；桌面壳与安装包不在本轮范围内，边界见文末。

[架构](docs/ARCHITECTURE.md) · [MCP 接入与协议](docs/MCP.md) · [验收记录](docs/ACCEPTANCE.md) · [原始构想 HTML](docs/reference/mcp-windows-agent.html)

## 快速开始

要求 Windows + Node.js 24（本机实测 24.22.0）+ pnpm 10。无需 Tauri、Rust、MSVC、Docker 或模型 API Key。

```powershell
pnpm install --frozen-lockfile
pnpm demo
```

`pnpm demo` 在空数据库里载入一块示例看板，等服务监听成功后在默认浏览器打开 `http://127.0.0.1:17420`。按 `Ctrl+C` 停止。

- 只想启动空看板：`pnpm start`。页面会给出「载入演示看板 / 新建空看板」两个入口。
- 换端口：`node bin/dusk-agent-relay.js --port 17421`。端口被占用时会直接报错，不会偷偷换端口让 MCP 配置失效。
- 换数据目录：`node bin/dusk-agent-relay.js --data-dir .\.data\my-board`，或设 `DUSK_RELAY_DATA_DIR`。
- 数据默认落在 `%LOCALAPPDATA%\DuskAgentRelay\relay.db`（WAL 模式，同目录还有 `-wal` / `-shm`）。
- 自动打开浏览器用的是 Windows `start`；如果没弹出来，手动访问终端打印的地址即可。

## 看它真的跑一次

保持 `pnpm demo` 运行，另开一个终端：

```powershell
pnpm demo:agents
```

这个脚本用官方 MCP 客户端分别以 `atlas`、`forge` 两个身份走真实 HTTP MCP，完成建卡、读卡、留言 @ 人、交接和收尾。浏览器看板会实时出现新卡片，最终停在「已完成」。它不调用任何大模型，只验证协议和交接链路。

要接自己的 MCP 客户端：打开右上角 **接入与触发 → 接入与复制**，选好身份后复制 `mcpServers` JSON 到客户端的 MCP 配置里。界面生成的是本机绝对路径，例如：

```json
{
  "mcpServers": {
    "dusk-agent-relay": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\mcxiaochen\\DSH\\projects\\dusk-agent-relay\\bin\\relay-shim.js", "--agent", "forge"]
    }
  }
}
```

`--agent` 是身份，不是登录凭据。任意支持 stdio MCP 的客户端都能用；直接走 HTTP 的客户端则请求 `POST http://127.0.0.1:17420/mcp` 并带 `X-Agent-Id: forge`。协议细节、五个 Tools 和两个 Resources 在 [docs/MCP.md](docs/MCP.md)。

给 Agent 的项目规则加一句即可开始手动协作：

> 动手前调用 `board_inbox`，用 `get_card(card_id)` 读完整上下文；完成后用 `add_comment` 汇报并用 `update_card` 交出下一棒。

## 自动唤醒怎么试

所有 Agent 默认是 **Manual**，不会擅自启动命令。唤醒规则只由本机控制台的 Human 配置，MCP 工具改不了它。

### 本地 Webhook（带签名）

1. 在终端里另开一个窗口运行接收器：

   ```powershell
   $env:DUSK_WEBHOOK_SECRET = '<保存后界面显示的签名密钥>'
   node scripts/webhook-receiver.mjs
   ```

   它会监听 `http://127.0.0.1:8787/dusk-hook`，打印事件并用 HMAC-SHA256 验签。不设置密钥也能收，只是跳过验签。

2. 浏览器 **接入与触发 → 自动触发 → Forge**：模式选 Webhook，URL 填 `http://127.0.0.1:8787/dusk-hook`，勾选启用并保存。首次保存会在表单里显示一次签名密钥，现在复制它给上一个终端。
3. 再运行 `pnpm demo:agents`，或让任何 MCP Agent 把卡片转派给 Forge / 留言 @ 到 Forge。
4. 打开的卡片时间线会多出留言；在 **运行日志** 里能看到 `成功/失败/超时/已暂停/被熔断`、耗时、stdout/stderr 摘要和错误原因。

请求体含 `event`、`cardId`、`boardId`、`agentId`、`workspacePath`、`prompt`、`reason`，签名是 `HMAC-SHA256(secret, 时间戳 + "." + 原始请求体)`，头为 `X-Dusk-Timestamp` 与 `X-Dusk-Signature: sha256=…`。

### 本地 CLI

在同一个面板选 CLI，程序只接受明确选定的 `.exe` 绝对路径，工作目录必须是已存在目录，参数按行传入且不经过 shell；`cmd.exe`、PowerShell 等脚本宿主会被拒绝。适合把 Antigravity/Claude Code 这类 CLI 的可执行文件配进来：

```text
程序：C:\Users\mcxiaochen\AppData\Local\...\node.exe
参数：C:\完整路径\你的脚本.mjs
      {card_id}
      {agent_id}
```

占位符支持 `{card_id}`、`{board_id}`、`{agent_id}`、`{prompt}`、`{title}`、`{reason}`，每个只替换单个参数。所有投递都写日志，退出码非零、超时和启动失败不会静默吞掉。

### 熔断与人工接管

一次实际转派或非自己的 @ 提及进入目标 Agent 的触发评估；**Human 的移动、批示、复位会清零 `hop_count` 并重置冷却窗口**。因此连环熔断通常由 Agent 之间的连续转派/提及触发：

- 连续自动跳数达到该 Agent 的 `maxHops`（默认 5）；
- 或距上次尝试不到 `cooldownSec` 秒；
- 触发被拦截后卡片转入「待人工」，追加一条 Relay 系统留言，原因写进日志。

顶栏「自动触发」是全局总闸。暂停时新唤醒不投递也不改卡片列，日志记 `paused`；恢复后不会自动补发旧事件。卡片抽屉里的 **复位到待处理** 会清零跳数和冷却窗口，之后重新转派或被 @ 才会再试。

## 已经能做什么

- **五列看板**：待处理 / 进行中 / 待交接 / 待人工 / 已完成；支持多个看板、新建卡片、标题与说明编辑、优先级、负责人、拖拽与下拉菜单换列。
- **卡片抽屉**：安全渲染 Markdown 时间线、@ 提及、本地文件路径（复制，不在浏览器里执行或自动打开）、以 Human 身份批示、复制交接指令。
- **真实 MCP 双传输**：无状态 Streamable HTTP `/mcp` + stdio 透明桥；5 个 Tools + 2 个 Resources；身份经 `X-Agent-Id` 或 shim `--agent` 传入。
- **SQLite 本地持久化**：6 张业务表、WAL、FTS5 留言/卡片搜索、未读提及按 Agent 记录，只在当前卡片的 `get_card` 后推进对应 Agent 的已读位置。
- **人工控制与审计**：全局暂停、Human 复位、触发配置、密钥只显示一次、投递日志、出错/失败摘要都可见。
- **安全边界**：只绑定 `127.0.0.1`；校验 Host/Origin 防 DNS rebinding 和跨站写；CSP 无外部脚本/字体/CDN；Markdown 先转义再渲染；Webhook 只许回环；CLI 无 shell。

## 目录

```text
dusk-agent-relay/
├── bin/                 启动器、stdio shim、Windows .cmd 包装
├── src/core/hub.js      状态机、留言、已读、搜索、触发器配置入口
├── src/db/              SQLite 迁移与连接
├── src/mcp/             5 Tools + 2 Resources + 无状态 HTTP 网关
├── src/triggers/        熔断评估、CLI/Webhook 执行器、配置校验
├── src/http/            REST、静态文件、WebSocket、本地边界
├── web/                 无构建步骤的 ES Modules + CSS 控制台
├── scripts/             双 Agent MCP 演示、Webhook 接收器
├── test/                核心、触发器、MCP、HTTP、CLI、UI 行为测试
└── docs/                架构、MCP 协议、验收记录、原始构想
```

### 数据与重置

停止服务后，整个数据目录就是这一份 Demo 的全部状态。想从头再来可以直接删除 `%LOCALAPPDATA%\DuskAgentRelay`（这是删除全部本地卡片和日志，不只是示例数据）；或者启动时用 `--data-dir` 指到一个新目录。

## 测试

```powershell
pnpm test
```

测试不联网、不调用模型、不启动真实外部 Agent。覆盖：核心状态机与 FTS；Webhook HMAC、CLI 成功/非零退出/超时、暂停、冷却、跳数、人工复位；官方 MCP 客户端走 HTTP 与 stdio 桥；Host/Origin/请求边界；重启持久化；真实 CLI 入口与双 Agent 演示脚本；最后用 happy-dom 驱动真实本地服务与前端模块，覆盖建卡、抽屉、留言、流转、搜索、设置、暂停、切板、WebSocket 推送。实际执行证据见 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md)。

## Demo 边界（先把话说清楚）

- **不是 Tauri 桌面安装包**：本轮交付的是本地服务 + 系统浏览器控制台：一条命令启动，不提供托盘、开机自启、MSI/EXE。`src/core`、REST/WS 和 `web/` 与壳解耦，后续可以在外面套 Tauri，把 `startRelay` 变成 sidecar 或内嵌服务。
- **不是独立 `relay-shim.exe`**：stdio 入口是 `bin/relay-shim.js`（由 `bin/relay-shim.cmd` 或生成的 JSON 用 `node.exe` 调起）。`node_modules` 和 Node 运行时装在本机；跨机器免 Node 分发需要后续做单文件打包与 CI。
- **没有替用户改第三方宿主配置**：控制台只生成并复制配置，不写 Cursor/Claude/Antigravity/DeepSeek Harness 的配置目录。官方 MCP TypeScript 客户端 v2 的 HTTP/stdio 行为已实测；Antigravity、Claude Code、具体 DSH webhook 规则的逐宿主实测不在本轮通过项里。
- **单用户本地信任模型**：没有登录和多用户隔离，不要绑定到非回环网卡或暴露到公网；同用户的本地进程能直接访问本机 API。
- **可视化边界**：本环境里无头 Edge 被沙箱权限限制、Computer Use 授权超时，所以没有拿到真实浏览器截图；UI 行为是通过 happy-dom 执行真实前端模块与真实 HTTP/WS 测试的。首次在真实浏览器打开时如果样式有偏差，属于尚未人工目测的部分；详见验收记录，不把 DOM 测试说成像素验收。

原始构想稿是 [docs/reference/mcp-windows-agent.html](docs/reference/mcp-windows-agent.html)，保留输入原样。实现与构想的差异都在本文和验收记录里写明。
