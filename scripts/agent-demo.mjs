#!/usr/bin/env node
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const base = process.env.DUSK_RELAY_URL || 'http://127.0.0.1:17420';

function unwrap(result) {
  if (result.isError) {
    const payload = result.structuredContent || JSON.parse(result.content?.find((item) => item.type === 'text')?.text || '{}');
    throw new Error(payload.error?.message || 'MCP 工具返回错误');
  }
  return result.structuredContent || JSON.parse(result.content?.find((item) => item.type === 'text')?.text || 'null');
}

async function connect(agentId) {
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { 'X-Agent-Id': agentId } },
  });
  const client = new Client({ name: 'dusk-relay-demo-' + agentId, version: '0.1.0' });
  await client.connect(transport);
  return { client, transport };
}

const boot = await (await fetch(base + '/api/bootstrap')).json();
if (!boot.boards.length) {
  console.error('还没有看板。先在浏览器打开 ' + base + '，点「载入演示看板」，再运行这个脚本。');
  process.exit(1);
}
const board = boot.boards.find((item) => item.name.includes('首发接力')) || boot.boards[0];
console.log('DuskAgentRelay:', base);
console.log('目标看板:', board.name);

const atlas = await connect('atlas');
const forge = await connect('forge');
try {
  console.log('\n[1] Atlas 通过 HTTP MCP 建卡并拆解…');
  const created = unwrap(await atlas.client.callTool({
    name: 'create_card',
    arguments: {
      board_id: board.id,
      title: 'Agent 实测交接 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      description_md: '由 `scripts/agent-demo.mjs` 发起。\n\n- Atlas 写清交接点\n- Forge 用另一个 MCP 身份读卡并收尾\n- 全程不需要手工模拟 JSON-RPC',
      assignee_id: 'atlas',
      priority: 'high',
    },
  }));
  const cardId = created.card.id;
  unwrap(await atlas.client.callTool({ name: 'get_card', arguments: { card_id: cardId } }));
  unwrap(await atlas.client.callTool({
    name: 'add_comment',
    arguments: {
      card_id: cardId,
      content_md: '拆解完成：请 Forge 核对时间线、提及和文件引用，再把卡片收尾。',
      mentions: ['forge'],
      artifacts: ['docs/MCP.md'],
    },
  }));
  unwrap(await atlas.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: 'in_progress' } }));
  unwrap(await atlas.client.callTool({
    name: 'update_card',
    arguments: { card_id: cardId, column_id: 'handoff', assignee_id: 'forge', priority: 'high' },
  }));
  console.log('    卡片 #' + cardId + ' 已交接给 Forge');

  console.log('[2] Forge 用另一个身份读收件箱和完整时间线…');
  const inbox = unwrap(await forge.client.callTool({ name: 'board_inbox', arguments: { board_id: board.id } }));
  const inInbox = inbox.cards.some((card) => card.id === cardId);
  if (!inInbox) throw new Error('Forge 的 board_inbox 里没有收到刚交接的卡片');
  const full = unwrap(await forge.client.callTool({ name: 'get_card', arguments: { card_id: cardId } }));
  console.log('    收到 ' + full.comments.length + ' 条留言，未读提及已清零；文件引用：' + full.comments.flatMap((item) => item.artifacts || []).join(', '));

  unwrap(await forge.client.callTool({
    name: 'add_comment',
    arguments: { card_id: cardId, content_md: 'Forge 已接手并验证：HTTP MCP 的时间线、提及与资源读取都正常，准备收尾。' },
  }));
  unwrap(await forge.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: 'in_progress' } }));
  unwrap(await forge.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: 'handoff' } }));
  unwrap(await forge.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: 'done' } }));

  const resource = await forge.client.readResource({ uri: 'relay://cards/' + cardId });
  const resourceCard = JSON.parse(resource.contents[0].text).card;
  console.log('[3] Forge 收尾：列 = ' + resourceCard.columnId + '，hop_count = ' + resourceCard.hopCount + '，已读资源 relay://cards/' + cardId);
  console.log('\n完成。打开 ' + base + ' 可以看到卡片 #' + cardId + ' 已在「已完成」列。');
} finally {
  await atlas.client.close().catch(() => {});
  await forge.client.close().catch(() => {});
}
