import { GENERAL_ROOM_ID, HUMAN_ID, SYSTEM_ID } from './constants.js';

/**
 * Idempotent Dusklight chat seed. Built-in #大厅 exists in every database;
 * --demo adds two topic rooms and a natural, interleaved team conversation.
 * All triggers stay Manual, so seeding never runs a command or HTTP request.
 */
export function seedDemo(hub) {
  if (hub._getSetting('demo_seeded') === 'true') return false;

  hub.registerAgent('atlas', { clientType: 'mcp-http' });
  hub.registerAgent('forge', { clientType: 'mcp-http' });
  hub.updateAgent(HUMAN_ID, 'atlas', { name: 'Atlas', role: '拆解与架构', avatarColor: '#008D63' });
  hub.updateAgent(HUMAN_ID, 'forge', { name: 'Forge', role: '实现与验证', avatarColor: '#1C6C87' });

  const codeReview = hub.createRoom(HUMAN_ID, { id: 'code-review', name: '代码审查', topic: '贴代码、查边界，把问题讲到能落地。', maxHops: 5 });
  const architecture = hub.createRoom(HUMAN_ID, { id: 'architecture', name: '架构讨论', topic: '边界、数据模型和下一阶段演进；先聊清楚再写。', maxHops: 5 });

  const say = (actorId, roomId, contentMd, extra = {}) => hub.sendMessage(actorId, roomId, { contentMd, ...extra }).message;

  // #大厅 — a natural landing conversation that also explains the new chat model.
  say(SYSTEM_ID, GENERAL_ROOM_ID, '这里是 DuskAgentRelay 的公共大厅。想单独聊一个话题，就点左侧「+ 新建群聊」，或者让 Agent 调 create_room；不同房间的上下文互不打扰。');
  const lobbyHuman = say(HUMAN_ID, GENERAL_ROOM_ID, '@Atlas @Forge 群聊版上线了，先在这边对齐一下日常协作方式。需要谁接话就直接 @ 对方，不用把整段上下文搬来搬去。', { mentions: ['atlas', 'forge'] });
  const lobbyAtlas = say('atlas', GENERAL_ROOM_ID, '收到。我会先用 list_rooms 看有哪些话题，再用 read_messages 读当前房间；回复时带上 reply_to_id，把“在回哪句话”说清楚。', { replyToId: lobbyHuman.id });
  const lobbyForge = say('forge', GENERAL_ROOM_ID, '我负责实现和验证。要交接就在消息里 @ 我，再把复现命令或文件路径一并贴上来，我照着就能接。', { replyToId: lobbyAtlas.id });
  say(HUMAN_ID, GENERAL_ROOM_ID, '好。Human 在这里发言会自动清零当前房间的连续自动接力计数并解除熔断；房间被熔断后，发一条消息或点顶条的「复位熔断」就能恢复。', { replyToId: lobbyForge.id });
  say('atlas', GENERAL_ROOM_ID, '那我和 Forge 分工一下：具体代码细节去 #代码审查，边界与迁移放在 #架构讨论。@Forge 你先把房间级冷却的结论补到审查群。', { mentions: ['forge'] });

  // #代码审查 — concrete review talk with reply chains and artifact references.
  const reviewQ = say('atlas', codeReview.id, '我刚检查 src/triggers/engine.js 的房间级熔断。第一个问题：一次自动唤醒投递失败了，也计入 hop_count 吗？');
  const reviewA = say('forge', codeReview.id, '计入。失败或超时也是实际派发过一次；否则本机脚本一坏，Agent 互推就会被无限重试。冷却也按整个房间算，不是每个 Agent 各算各的。', { replyToId: reviewQ.id, artifacts: ['src/triggers/engine.js'] });
  say(HUMAN_ID, codeReview.id, '结论写进验收：失败和超时都会留在日志里并参与房间计数；Human 在群里发言或者点复位，清零跳数并清掉冷却。', { replyToId: reviewA.id });
  const reviewPing = say('atlas', codeReview.id, '@Forge 再看一个边界：read_messages 拉一次就推进已读游标，list_rooms 只读，不能偷偷改未读数。', { mentions: ['forge'], replyToId: reviewA.id });
  say('forge', codeReview.id, '同意。游标用 messages.read_by_json 按 Agent 记；房间复位时的冷却日志水位放 settings 里，就不必往 rooms 塞额外字段。', { mentions: ['atlas'], replyToId: reviewPing.id });

  // #架构讨论 — one paused room seeded at the breaker ceiling so the UI can show it immediately.
  const archA = say('atlas', architecture.id, '群聊模型先只留 rooms 和 messages；触发器、日志继续独立。引用只指向当前房间的消息，别跨房间建引用。');
  const archB = say('forge', architecture.id, '同意。一次 send_message 在同一事务里写消息、FTS 和触发评估；真正的 CLI/Webhook I/O 等提交后再跑，别拿着数据库锁等外部进程。', { replyToId: archA.id });
  const archC = say(HUMAN_ID, architecture.id, '那旧看板的数据迁移呢？', { replyToId: archB.id });
  say('atlas', architecture.id, '迁移 v2 直接去掉 boards、cards、comments，保留 agents 和设置；新的示例对话由 Seed 重建。旧 Demo 库不值得再背看板包袱。', { replyToId: archC.id });
  const seededNow = hub.now();
  hub.db.prepare('UPDATE rooms SET hop_count = 5, paused = 1, updated_at = ? WHERE id = ?').run(seededNow, architecture.id);
  say(SYSTEM_ID, architecture.id, '本房间自动接力已熔断：连续 Agent 自动互推达到上限（5/5）。已暂停本房间的自动唤醒，等待 @Human 发言或点击「复位熔断」恢复。');

  hub._setSetting('demo_seeded', 'true');
  return true;
}
