import assert from 'node:assert/strict';
import http from 'node:http';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createShim } from '../src/shim.js';
import { parseToolJson, withRelay } from './helpers.js';

async function connectHttp(relay, agentId, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (agentId !== undefined) headers['X-Agent-Id'] = agentId;
  const transport = new StreamableHTTPClientTransport(new URL(relay.url + '/mcp'), { requestInit: { headers } });
  const client = new Client({ name: 'test-' + (agentId || 'anonymous'), version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

/** Official MCP Client transport wired in-process to the real stdio shim and HTTP server. */
class ShimClientTransport {
  constructor(argv) {
    this.argv = argv;
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stderrText = '';
    this.onmessage = undefined;
    this.onclose = undefined;
    this.onerror = undefined;
    this.shim = null;
    this.reader = null;
  }

  async start() {
    this.stderr.on('data', (chunk) => { this.stderrText += String(chunk); });
    this.reader = readline.createInterface({ input: this.stdout, crlfDelay: Infinity });
    this.reader.on('line', (line) => {
      if (!line.trim()) return;
      try { this.onmessage?.(JSON.parse(line)); } catch (error) { this.onerror?.(error); }
    });
    this.shim = createShim({ argv: this.argv, stdin: this.stdin, stdout: this.stdout, stderr: this.stderr });
  }

  async send(message) { this.stdin.write(JSON.stringify(message) + '\n'); }

  async close() {
    this.stdin.end();
    await this.shim?.done;
    this.reader?.close();
    this.onclose?.();
  }
}

test('MCP HTTP: exactly four chat tools, room unread, reply_to, read cursors and identity requirements', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;

  const architect = await connectHttp(relay, 'architect');
  t.after(() => architect.client.close());
  const builder = await connectHttp(relay, 'builder');
  t.after(() => builder.client.close());
  const anonymous = await connectHttp(relay, undefined);
  t.after(() => anonymous.client.close());
  relay.hub.registerAgent('architect', { clientType: 'mcp-http' });
  relay.hub.registerAgent('builder', { clientType: 'mcp-http' });
  relay.hub.updateAgent('human', 'architect', { name: 'Architect', role: '拆解与架构' });
  relay.hub.updateAgent('human', 'builder', { name: 'Builder', role: '实现与验证' });

  const listed = await architect.client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ['create_room', 'list_rooms', 'read_messages', 'send_message']);
  const tools = Object.fromEntries(listed.tools.map((tool) => [tool.name, tool]));
  assert.equal(tools.list_rooms.annotations.readOnlyHint, true);
  assert.equal(tools.read_messages.annotations.readOnlyHint, false);
  assert.equal(tools.send_message.annotations.destructiveHint, false);
  assert.equal(tools.create_room.annotations.destructiveHint, false);
  for (const name of ['list_rooms', 'send_message', 'read_messages', 'create_room']) {
    assert.match(tools[name].description, /room|群聊/i);
  }
  assert.match(tools.send_message.description, /reply_to_id/);
  assert.match(tools.send_message.description, /mention/i);
  assert.match(tools.read_messages.description, /read_messages|read/i);
  assert.equal(tools.list_rooms.inputSchema.required, undefined);
  const capabilities = architect.client.getServerCapabilities();
  assert.equal(Boolean(capabilities?.resources), false, 'no legacy MCP resources capability');
  const resources = await architect.client.listResources();
  assert.deepEqual(resources.resources, []);
  const templates = await architect.client.listResourceTemplates();
  assert.deepEqual(templates.resourceTemplates, []);

  const anonRooms = parseToolJson(await anonymous.client.callTool({ name: 'list_rooms', arguments: {} }));
  assert.equal(anonRooms.actor_id, null);
  assert.equal(anonRooms.rooms.every((room) => room.unread_count === 0), true);
  assert.equal(anonRooms.rooms.some((room) => room.room_id === 'general' && room.name === '大厅'), true);
  assert.equal('messages' in anonRooms.rooms[0], false);
  const noIdentity = await anonymous.client.callTool({ name: 'send_message', arguments: { room_id: 'general', content_md: 'who am i' } });
  assert.equal(noIdentity.isError, true);
  assert.equal(parseToolJson(noIdentity).error.code, 'AGENT_ID_REQUIRED');
  const fallback = parseToolJson(await anonymous.client.callTool({ name: 'list_rooms', arguments: { agent_id: 'query-agent' } }));
  assert.equal(fallback.actor_id, 'query-agent');

  const created = parseToolJson(await architect.client.callTool({
    name: 'create_room', arguments: { name: 'MCP 实测', topic: '通过 HTTP MCP 的群聊' },
  }));
  const roomId = created.room.room_id;
  assert.equal(created.actor_id, 'architect');
  assert.equal(created.room.name, 'MCP 实测');
  assert.equal(created.room.topic, '通过 HTTP MCP 的群聊');
  assert.equal(created.room.hop_count, 0);
  assert.equal(created.room.max_hops, 5);
  assert.equal(created.room.paused, false);

  const sentResponse = await architect.client.callTool({
    name: 'send_message',
    arguments: { room_id: roomId, content_md: '@Builder please **read** this.', mentions: ['builder'], artifacts: ['test/mcp.test.js'] },
  });
  assert.equal(sentResponse.isError, undefined, JSON.stringify(sentResponse));
  const sent = parseToolJson(sentResponse);
  const messageId = sent.message.message_id;
  assert.equal(sent.message.room_id, roomId);
  assert.equal(sent.message.author_id, 'architect');
  assert.equal(sent.message.author_name, 'Architect');
  assert.equal(sent.message.content_md, '@Builder please **read** this.');
  assert.deepEqual(sent.message.mentions, ['builder']);
  assert.deepEqual(sent.message.artifacts, ['test/mcp.test.js']);
  assert.equal(sent.message.reply_to_id, null);
  assert.deepEqual(sent.trigger_log_ids, []);

  const builderRooms = parseToolJson(await builder.client.callTool({ name: 'list_rooms', arguments: {} }));
  assert.equal(builderRooms.actor_id, 'builder');
  const builderTarget = builderRooms.rooms.find((room) => room.room_id === roomId);
  assert.equal(builderTarget.unread_count, 1);
  assert.equal(builderTarget.last_message.message_id, messageId);
  assert.equal(builderTarget.last_message.author_name, 'Architect');
  assert.ok(builderRooms.online_agents.some((agent) => agent.agent_id === 'builder'));
  assert.equal(builderRooms.online_agents.some((agent) => agent.agent_id === 'system'), false);

  const unread = parseToolJson(await builder.client.callTool({ name: 'read_messages', arguments: { unread_only: true, limit: 10 } }));
  assert.equal(unread.actor_id, 'builder');
  assert.equal(unread.unread_only, true);
  const incoming = unread.messages.find((message) => message.message_id === messageId);
  assert.ok(incoming);
  assert.equal(incoming.room_name, 'MCP 实测');
  assert.equal(incoming.author_name, 'Architect');
  assert.equal(unread.read_up_to[roomId], messageId);
  const afterRead = parseToolJson(await builder.client.callTool({ name: 'list_rooms', arguments: {} }));
  assert.equal(afterRead.rooms.find((room) => room.room_id === roomId).unread_count, 0);
  const missingRoom = await builder.client.callTool({ name: 'read_messages', arguments: { limit: 5 } });
  assert.equal(missingRoom.isError, true);
  assert.equal(parseToolJson(missingRoom).error.code, 'ROOM_ID_REQUIRED');

  const reply = parseToolJson(await builder.client.callTool({
    name: 'send_message',
    arguments: { room_id: roomId, content_md: '@Architect got it.', mentions: ['architect'], reply_to_id: messageId },
  }));
  assert.equal(reply.message.reply_to_id, messageId);
  assert.equal(reply.message.reply_to.message_id, messageId);
  assert.equal(reply.message.reply_to.author_name, 'Architect');
  const replyId = reply.message.message_id;

  const caughtUp = parseToolJson(await architect.client.callTool({ name: 'read_messages', arguments: { unread_only: true } }));
  assert.ok(caughtUp.messages.some((message) => message.message_id === replyId && message.reply_to?.message_id === messageId));
  const architectRooms = parseToolJson(await architect.client.callTool({ name: 'list_rooms', arguments: {} }));
  assert.equal(architectRooms.rooms.find((room) => room.room_id === roomId).unread_count, 0);
  const since = parseToolJson(await builder.client.callTool({ name: 'read_messages', arguments: { room_id: roomId, since_id: messageId, limit: 20 } }));
  assert.deepEqual(since.messages.map((message) => message.message_id), [replyId]);
  assert.equal(since.read_up_to[roomId], replyId);

  const badRoom = await architect.client.callTool({ name: 'send_message', arguments: { room_id: 'no-such-room', content_md: 'hello?' } });
  assert.equal(badRoom.isError, true);
  assert.equal(parseToolJson(badRoom).error.code, 'ROOM_NOT_FOUND');
  const badReply = await architect.client.callTool({ name: 'send_message', arguments: { room_id: roomId, content_md: 'bad', reply_to_id: 99999 } });
  assert.equal(badReply.isError, true);
  assert.equal(parseToolJson(badReply).error.code, 'MESSAGE_NOT_FOUND');
});

test('MCP stdio shim: official client sees the same four tools and identifies as mcp-stdio', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  const transport = new ShimClientTransport(['--agent', 'shim-worker', '--url', relay.url + '/mcp']);
  const client = new Client({ name: 'shim-test-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ['create_room', 'list_rooms', 'read_messages', 'send_message']);
  const rooms = parseToolJson(await client.callTool({ name: 'list_rooms', arguments: {} }));
  assert.equal(rooms.actor_id, 'shim-worker');
  const created = parseToolJson(await client.callTool({ name: 'create_room', arguments: { name: 'Stdio Lounge', topic: 'in-process pipe' } }));
  const roomId = created.room.room_id;
  const sent = parseToolJson(await client.callTool({ name: 'send_message', arguments: { room_id: roomId, content_md: 'A real proxied MCP message.' } }));
  assert.equal(sent.message.author_id, 'shim-worker');
  const agent = relay.hub.listAgents().find((item) => item.id === 'shim-worker');
  assert.equal(agent.clientType, 'mcp-stdio');
  assert.equal(relay.hub.listMessages(roomId).messages.some((message) => message.contentMd === 'A real proxied MCP message.'), true);
});

test('local HTTP boundary: Host/Origin guards, JSON content type and removed board routes', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  const evilOrigin = await fetch(relay.url + '/api/bootstrap', { headers: { Origin: 'http://evil.example' } });
  assert.equal(evilOrigin.status, 403);
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: relay.port, path: '/api/health', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
  });
  assert.equal(badHostStatus, 403);
  const wrongType = await fetch(relay.url + '/api/rooms', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"name":"x"}' });
  assert.equal(wrongType.status, 415);
  const notJson = await fetch(relay.url + '/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(notJson.status, 400);
  const mcpWrongOrigin = await fetch(relay.url + '/mcp', {
    method: 'POST', headers: { Origin: 'http://evil.example', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}',
  });
  assert.equal(mcpWrongOrigin.status, 403);
  for (const oldRoute of ['/api/boards', '/api/cards']) {
    const response = await fetch(relay.url + oldRoute);
    assert.equal(response.status, 404, oldRoute);
  }
});
