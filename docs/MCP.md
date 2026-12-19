# MCP 接入与协议

## 端点与身份

- **Streamable HTTP**：`POST http://127.0.0.1:17420/mcp`（端口随 `--port` 变化）。无状态：每个请求建一个新的 MCP 实例，不发送、不依赖 `Mcp-Session-Id`。
- **stdio**：`bin/relay-shim.js` / `bin/relay-shim.cmd` 把 stdin/stdout 的 JSON-RPC 逐行 POST 到同一个 HTTP 端点，再原样回写 JSON 或 SSE 消息。
- 控制器生成的 stdio 配置使用当前机器上的 `process.execPath`、shim 绝对路径和选中的 `--agent`：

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

也可以在命令行手动运行：

```powershell
.\bin\relay-shim.cmd --agent forge
.\bin\relay-shim.cmd --agent forge --url http://127.0.0.1:17420/mcp
```

身份解析顺序：`X-Agent-Id` 请求头 > `?agent=forge` 查询参数 > `board_inbox` 的 `agent_id` 兜底。id 会规范为小写，格式 `[a-z0-9][a-z0-9_-]{0,31}`；`human`、`system` 是保留身份，从 MCP 使用会被拒绝。第一次出现的非保留 id 自动登记成 Agent（来源记为 `mcp-http` / `mcp-stdio`），同时获得一份默认 Manual 触发器。

`relay-shim` 的参数：`--agent <id>` 必填；`--url <http://127.0.0.1:.../mcp>` 可选；`--help`。连接不上时它会向对应 request id 返回 JSON-RPC 错误（-32000），并把重启提示写到 stderr，stdout 不会混入日志。

## Tools（5）

返回约定：成功时给出 `content[0].text`（JSON 字符串）和 `structuredContent`（同一对象）。业务错误不会让进程崩：返回 `isError: true`，JSON 内是 `{ "error": { "code": "…", "message": "…" } }`。

### `board_inbox`

```json
{ "agent_id": "可选，仅无传输身份时兜底", "board_id": 1 }
```

两个参数都可选。只返回指派给当前 Agent 且未在 `done` 的卡片摘要（不返回全文留言）：

```json
{
  "agentId": "forge",
  "boardId": null,
  "cards": [{
    "id": 3, "boardId": 1, "title": "…", "columnId": "handoff", "assigneeId": "forge",
    "priority": "normal", "hopCount": 1, "commentCount": 2,
    "unreadMentionCount": 1,
    "unreadMentions": [{ "commentId": 5, "authorId": "atlas", "createdAt": "…", "snippet": "…" }],
    "lastCommentBody": "…"
  }],
  "note": "compact card list; use get_card(card_id) for complete Markdown and comments"
}
```

`unreadMentionCount` 只统计提及自己的未读留言（按当前 Agent 的已读水位），不推进已读。

### `get_card`

```json
{ "card_id": 3, "since_comment_id": 5 }
```

`since_comment_id` 可选；只影响返回的 comments 列表，卡片元数据和 board 仍会返回。返回 `{card, board, comments, readUpTo}`；comment 不含 `readBy` 内部字段。**会把当前 Agent 的已读水位推进到本次返回的最大留言 id**（未带 since 时通常就是整张卡最新一条）；因此读完卡片后，下一次 `board_inbox` 的未读提及会减少/清零。

### `create_card`

```json
{
  "title": "必填，1–200 字符",
  "description_md": "必填字符串，≤50000 字符，可为空串",
  "column_id": "可选，默认 backlog",
  "assignee_id": "可选，默认未指派",
  "priority": "low | normal | high | urgent，默认 normal",
  "board_id": 1
}
```

`board_id` 是可选的实现扩展；省略时用第一个看板。返回 `{card, boardId, columnId}`。**建卡本身不触发自动唤醒**。未知的 `assignee_id` 会自动登记为 Agent（Manual）。

### `add_comment`

```json
{
  "card_id": 3,
  "content_md": "必填，Markdown，≤20000 字符",
  "mentions": ["forge", "human"],
  "artifacts": ["src/core/hub.js", "docs/MCP.md"]
}
```

返回：

```json
{
  "comment": { "id": 7, "cardId": 3, "authorId": "atlas", "contentMd": "…", "mentions": ["forge"], "artifacts": ["docs/MCP.md"], "createdAt": "…" },
  "triggerLogIds": [12],
  "triggerResults": [{ "logId": 12, "status": "queued", "systemCommentId": null }]
}
```

`triggerResults[].status` 可能是 `queued`、`paused`、`blocked`；manual/未启用时不会出现在这里。`mentions` 里的未知非保留 id 会自动登记；`system` 不能作为提及；不要求正文里真的出现 `@id`，但控制台里的 @ 按钮会同时把 id 填入 `mentions`。

### `update_card`

```json
{
  "card_id": 3,
  "column_id": "handoff",
  "assignee_id": "forge",
  "priority": "high"
}
```

三个更新字段至少一个；`assignee_id: null` 表示取消指派。返回 `{card, triggerLogIds, boardId}`。**只有负责人真的变化、且新负责人是另一个非 Human Agent 时**才进入目标触发评估。不是通用日志修改器：Agent 不能改标题/说明，也不能操作 `blocked` / `done` 里的卡片。

## Resources（2，只读）

- `relay://board/summary`：`application/json`。看板列表（含每列卡片数、未完成卡片摘要、工作目录）、Agent 摘要、全局 `automationPaused` 与生成时间。
- `relay://cards/{id}`：`application/json`。完整 `{card, board, comments}`；不会推进任何已读水位。

两个 URI 都可用资源列表发现：`resources/list` 返回 summary，`resources/templates/list` 返回卡片模板；读卡片用 `resources/read`。

## 状态机

| 当前列 | MCP Agent 可以移动到 |
| --- | --- |
| `backlog` | `in_progress`、`blocked` |
| `in_progress` | `handoff`、`blocked` |
| `handoff` | `in_progress`、`done`、`blocked` |
| `blocked` | 不能；只有 Human 复位或移动 |
| `done` | 不能；只有 Human 可以重开 |

Human 在前端可任意换列、取消/更改负责人、编辑标题/说明。Human 的换列/换负责人/留言会清零跳数并清除冷却。非法 Agent 流转返回 `isError` 的 `ILLEGAL_TRANSITION`；对 blocked/done 卡片的 Agent 更新返回 `CARD_LOCKED`。

## 自动唤醒事件

触发器由 Human 在控制台配置，没有 MCP 配置工具。触发条件：实际转派给另一 Agent，或留言 `mentions` 里包含非自己的 Agent（`create_card`、读操作不触发）。

### CLI 模式

- `program`：绝对 `.exe`；拒绝命令解释器/脚本宿主。
- `cwd`：已存在绝对目录。
- `args`：最多 32 个字符串，每个参数内可使用 `{card_id}`、`{board_id}`、`{agent_id}`、`{prompt}`、`{title}`、`{reason}`，逐项替换，永不拼接 shell。
- `timeoutSec`：1–120；标准输出/错误只存尾部（最多 8192 字符/项）。

### Webhook 模式

- 只接受回环 `http://` URL，无内嵌凭据，禁重定向；`timeoutSec` 1–120。
- 原始 body 是如下 JSON 对象（键顺序以实际发送为准）：

```json
{
  "event": "card.assigned | card.mentioned",
  "agentId": "forge",
  "cardId": 3,
  "boardId": 1,
  "boardName": "…",
  "workspacePath": "C:\\path\\to\\project",
  "cardTitle": "…",
  "columnId": "handoff",
  "prompt": "DuskAgentRelay 任务接力：#3 …",
  "reason": "assigned | mentioned",
  "timestamp": "2026-12-19T05:00:00.000Z",
  "triggerLogId": 12
}
```

- 请求头：`Content-Type: application/json`、`X-Dusk-Event: card.assigned`（或 `card.mentioned`）、`X-Dusk-Timestamp: <unix 秒>`、`X-Dusk-Signature: sha256=<hex>`。
- 签名：`hex(HMAC-SHA256(secret, timestamp + "." + 原始请求体))`。接收端务必对原始字节验签，不要先 parse 再 stringify。仓库里的 `scripts/webhook-receiver.mjs` 是可用示例。
- 密钥在首次保存 Webhook 配置时生成，界面只显示一次；之后 `bootstrap` 只返回 `hasSecret: true`，不返回密钥。勾选「轮换签名密钥」再保存可生成新值。

### 熔断判定与日志状态

目标触发器必须 `enabled` 且不是 Manual；评估顺序是：done/blocked 不唤醒 → 全局暂停 `paused`（不改列、不增跳数）→ 冷却/达到 `maxHops` → `blocked`（卡片进 blocked、系统留言、日志）→ 否则 `hop_count+1`、`queued`，提交后异步派发。派发结果：`success` / `failed` / `timeout`；`running` 是中间态。任何已派发尝试（包括失败/超时）都会参与下一次的冷却与跳数判断。

人工动作重置后不会自动补发旧事件；重新转派或 @ 才会再次评估。

## 常用代码与错误

- `AGENT_ID_REQUIRED`：工具没有可解析的身份；传 `X-Agent-Id` / `?agent=` / `board_inbox.agent_id`。
- `RESERVED_AGENT_ID`：在 MCP 侧自称 human/system。
- `ILLEGAL_TRANSITION` / `CARD_LOCKED`：见状态机。
- `CARD_NOT_FOUND` / `BOARD_NOT_FOUND` / `AGENT_NOT_FOUND`：对象不存在。
- `VALIDATION_ERROR` / `TRIGGER_CONFIG_INVALID`：参数或触发器配置不合法。
- HTTP 层还有 `HOST_NOT_ALLOWED`、`ORIGIN_NOT_ALLOWED`、`UNSUPPORTED_MEDIA_TYPE`、`PAYLOAD_TOO_LARGE`、`INVALID_JSON`、`NOT_FOUND`。
