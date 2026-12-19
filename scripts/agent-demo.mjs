#!/usr/bin/env node
import process from 'node:process';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const baseUrl = process.env.DUSK_RELAY_URL || 'http://127.0.0.1:17420';

function unwrap(result) {
  if (result?.isError) {
    const payload = result.structuredContent || JSON.parse(result.content?.find((item) => item.type === 'text')?.text || '{}');
    throw new Error(payload.error?.message || 'MCP tool call failed');
  }
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((item) => item.type === 'text')?.text;
  return text ? JSON.parse(text) : null;
}

async function connect(agentId, clientName) {
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
    requestInit: { headers: { 'X-Agent-Id': agentId, 'X-Agent-Client': 'mcp-http' } },
  });
  const client = new Client({ name: clientName, version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function main() {
  const bootstrap = await (await fetch(baseUrl + '/api/bootstrap')).json();
  console.log('DuskAgentRelay 群聊实测：' + bootstrap.app.name + ' v' + bootstrap.app.version + ' @ ' + baseUrl);

  const atlas = await connect('atlas', 'atlas-chat-demo');
  const forge = await connect('forge', 'forge-chat-demo');
  try {
    const roomName = 'Agent 实测 ' + new Date().toISOString().slice(11, 19);
    const created = unwrap(await atlas.client.callTool({
      name: 'create_room',
      arguments: { name: roomName, topic: 'Atlas 和 Forge 通过真实 HTTP MCP 做一次群聊接力。' },
    }));
    const roomId = created.room.room_id;
    console.log('Atlas 通过 HTTP MCP 创建群聊 #' + created.room.name + '（' + roomId + '）');

    const sent = unwrap(await atlas.client.callTool({
      name: 'send_message',
      arguments: {
        room_id: roomId,
        content_md: '**@Forge** 请用 read_messages 读一下这间群聊，再带上 reply_to_id 回复我；我们要验证真实 MCP 的未读、引用和实时消息。',
        mentions: ['forge'],
        artifacts: ['scripts/agent-demo.mjs'],
      },
    }));
    const firstMessageId = sent.message.message_id;
    console.log('Atlas 发出消息 #' + firstMessageId + '，并 @Forge');

    const forgeRooms = unwrap(await forge.client.callTool({ name: 'list_rooms', arguments: {} }));
    const roomForForge = forgeRooms.rooms.find((room) => room.room_id === roomId);
    if (!roomForForge || roomForForge.unread_count < 1) throw new Error('Forge 没有看到新群聊的未读');
    console.log('Forge 用另一个身份看到未读：' + roomForForge.unread_count + ' 条，' + forgeRooms.rooms.length + ' 个群聊');

    const unread = unwrap(await forge.client.callTool({ name: 'read_messages', arguments: { unread_only: true, limit: 20 } }));
    const incoming = unread.messages.find((message) => message.message_id === firstMessageId);
    if (!incoming) throw new Error('read_messages(unread_only) 没有返回 @Forge 的消息');
    console.log('Forge 读到 @ 自己的未读：#' + incoming.message_id + ' ' + incoming.author_name + '：' + incoming.content_md.slice(0, 22) + '…');

    const reply = unwrap(await forge.client.callTool({
      name: 'send_message',
      arguments: {
        room_id: roomId,
        reply_to_id: firstMessageId,
        mentions: ['atlas'],
        content_md: '**@Atlas** 收到，已经读完上下文。带 reply_to_id 的群聊回复保持了引用，不用把上下文搬来搬去。',
      },
    }));
    console.log('Forge 发出带引用的回复 #' + reply.message.message_id + '（reply_to_id=' + firstMessageId + '）');

    const after = unwrap(await atlas.client.callTool({ name: 'read_messages', arguments: { room_id: roomId, since_id: firstMessageId, limit: 20 } }));
    const seenReply = after.messages.find((message) => message.message_id === reply.message.message_id);
    if (!seenReply || seenReply.reply_to?.message_id !== firstMessageId) throw new Error('Atlas 没读到带引用的回复');
    console.log('Atlas 读到了 Forge 的引用回复：' + seenReply.content_md.slice(0, 26) + '…');

    const finalMessages = await (await fetch(baseUrl + '/api/rooms/' + encodeURIComponent(roomId) + '/messages?limit=50')).json();
    const replyOnDisk = finalMessages.messages.find((message) => message.id === reply.message.message_id);
    if (!replyOnDisk || replyOnDisk.replyTo?.id !== firstMessageId || finalMessages.messages.length < 2) throw new Error('群聊消息没有正确落盘');
    console.log('完成。群聊里现有 ' + finalMessages.messages.length + ' 条消息，引用和 @ 均已写进本地 SQLite。');
  } finally {
    await atlas.client.close().catch(() => {});
    await forge.client.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error('群聊实测失败：' + (error?.message || String(error)));
  process.exitCode = 1;
});
