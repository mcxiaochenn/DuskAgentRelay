import { HUMAN_ID, STANDARD_COLUMNS } from './constants.js';

/**
 * Idempotent sample board for `pnpm demo` / the empty-state button. All triggers
 * stay manual, so loading the samples never launches a process or web request.
 */
export function seedDemo(hub) {
  if (hub.listBoards().length > 0) return false;

  const atlas = hub.registerAgent('atlas', { clientType: 'mcp-http' }).agent;
  const forge = hub.registerAgent('forge', { clientType: 'mcp-http' }).agent;
  hub.updateAgent(HUMAN_ID, 'atlas', { name: 'Atlas', role: '拆解与架构', avatarColor: '#008D63' });
  hub.updateAgent(HUMAN_ID, 'forge', { name: 'Forge', role: '实现与验证', avatarColor: '#1C6C87' });

  const board = hub.createBoard(HUMAN_ID, { name: 'DuskAgentRelay 首发接力', workspacePath: hub.rootDir });

  const backlog = hub.createCard(HUMAN_ID, {
    boardId: board.id,
    title: '补齐 Windows 启动说明',
    descriptionMd: '把 Demo 的启动条件、数据目录和 reset 边界写进 README。\n\n- Node 24 前置\n- 双击或 `pnpm demo` 入口\n- 明确浏览器版与 Tauri 桌面壳的边界',
    priority: 'normal',
  }).card;

  const working = hub.createCard(HUMAN_ID, {
    boardId: board.id,
    title: '让两个 Agent 真正交一次棒',
    descriptionMd: '目标不是“接口能调通”，而是 Atlas 能拆解，Forge 能接手并留下可复核的结论。\n\n## 验收\n\n1. HTTP MCP 与 stdio shim 都能调用\n2. 留言带 @ 和本地文件路径\n3. 卡片按状态机交接，数据重启不丢',
    assigneeId: atlas.id,
    columnId: 'in_progress',
    priority: 'high',
  }).card;

  hub.addComment(HUMAN_ID, working.id, {
    contentMd: '先把交接验收点定下来，再交给 Forge 做一次真实调用。别把纯函数测试当成 MCP 客户端实测。',
  });
  hub.addComment(atlas.id, working.id, {
    contentMd: '验收点已经拆成三步：\n\n1. 用官方客户端走一遍 HTTP `tools/list` 和 `tools/call`\n2. 用 stdio shim 调 `board_inbox` / `get_card`\n3. 把实际输出和测试文件路径写回卡片\n\n@forge 接手时先跑 `pnpm test`，再补一条真实交接记录。',
    mentions: [forge.id],
    artifacts: ['test/mcp.test.js', 'docs/MCP.md'],
  });

  const handoff = hub.createCard(HUMAN_ID, {
    boardId: board.id,
    title: '审查控制台交互',
    descriptionMd: '检查三件事：拖拽之外必须有键盘可用的移动菜单；卡片抽屉要把焦点收进去；1280px 以下不要把工具栏挤坏。',
    assigneeId: atlas.id,
    priority: 'normal',
  }).card;
  hub.updateCard(HUMAN_ID, handoff.id, { columnId: 'handoff', assigneeId: forge.id });
  hub.addComment(HUMAN_ID, handoff.id, {
    contentMd: '设计稿的矿绿色留给状态和交接线，不要满屏铺渐变。@forge 审完把问题和通过项分开写。',
    mentions: [forge.id],
  });
  hub.db.prepare('UPDATE cards SET hop_count = 2 WHERE id = ?').run(handoff.id);

  const blocked = hub.createCard(HUMAN_ID, {
    boardId: board.id,
    title: '验证冷却期熔断',
    descriptionMd: '这张卡是熔断状态的样例：`hop_count` 已达到当前上限 5。\n\nHuman 点击「复位到待处理」会清零跳数与冷却窗口；之后重新转派或 @ 才会再次唤醒。',
    assigneeId: forge.id,
    priority: 'urgent',
  }).card;
  hub.updateCard(HUMAN_ID, blocked.id, { columnId: 'blocked' });
  hub.db.prepare('UPDATE cards SET hop_count = 5 WHERE id = ?').run(blocked.id);
  hub.addComment('system', blocked.id, {
    contentMd: '自动接力已拦截：连续跳转已达上限（5/5）。目标 Agent：forge。演示数据仅展示熔断后的状态，没有执行任何外部命令。',
  });

  const done = hub.createCard(HUMAN_ID, {
    boardId: board.id,
    title: '初始化独立仓库',
    descriptionMd: '`dusk-agent-relay` 仓库已在 `projects/` 下独立初始化，原始构想 HTML 收进 `docs/reference/`。',
    assigneeId: atlas.id,
    columnId: 'in_progress',
    priority: 'high',
  }).card;
  hub.addComment(atlas.id, done.id, {
    contentMd: '已核对 `.gitignore` 与锁文件，种子数据不入库，数据库默认落在 `%LOCALAPPDATA%\\DuskAgentRelay`。',
  });
  hub.updateCard(HUMAN_ID, done.id, { columnId: 'handoff' });
  hub.updateCard(HUMAN_ID, done.id, { columnId: 'done' });

  return true;
}
