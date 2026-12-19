import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import test from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { createShim } from '../src/shim.js';
import { parseToolJson, withRelay } from './helpers.js';

async function connectHttp(relay, agentId, extraHeaders = {}) {
  const transport = new StreamableHTTPClientTransport(new URL(`${relay.url}/mcp`), {
    requestInit: { headers: { 'X-Agent-Id': agentId, ...extraHeaders } },
  });
  const client = new Client({ name: `test-${agentId}`, version: '1.0.0' });
  await client.connect(transport);
  return { client, transport };
}

/** An official MCP Client transport wired in-process to the real shim and HTTP server. */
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

  async send(message) {
    this.stdin.write(JSON.stringify(message) + '\n');
  }

  async close() {
    this.stdin.end();
    await this.shim?.done;
    this.reader?.close();
    this.onclose?.();
  }
}

test('MCP HTTP: five tools, two resource surfaces, identity, read markers and state rules', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  relay.hub.createBoard('human', { name: 'MCP board', workspacePath: relay.rootDir });

  const architect = await connectHttp(relay, 'architect');
  t.after(() => architect.client.close());
  const builder = await connectHttp(relay, 'builder');
  t.after(() => builder.client.close());

  const listed = await architect.client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), ['add_comment', 'board_inbox', 'create_card', 'get_card', 'update_card']);
  const resources = await architect.client.listResources();
  assert.ok(resources.resources.some((resource) => resource.uri === 'relay://board/summary'));
  const templates = await architect.client.listResourceTemplates();
  assert.ok(templates.resourceTemplates.some((template) => template.uriTemplate === 'relay://cards/{id}'));

  const createdResult = await architect.client.callTool({
    name: 'create_card',
    arguments: { title: 'Real MCP handoff', description_md: 'Created over **Streamable HTTP**.', assignee_id: 'architect' },
  });
  assert.equal(createdResult.isError, undefined);
  const created = parseToolJson(createdResult);
  const cardId = created.card.id;
  assert.equal(created.columnId, 'backlog');

  const summary = await architect.client.readResource({ uri: 'relay://board/summary' });
  assert.equal(summary.contents[0].mimeType, 'application/json');
  assert.equal(JSON.parse(summary.contents[0].text).boards[0].openCards.some((card) => card.id === cardId), true);

  const assigned = await architect.client.callTool({ name: 'update_card', arguments: { card_id: cardId, assignee_id: 'builder' } });
  assert.equal(parseToolJson(assigned).card.assigneeId, 'builder');

  let inbox = parseToolJson(await builder.client.callTool({ name: 'board_inbox', arguments: {} }));
  assert.equal(inbox.cards.length, 1);
  assert.equal(inbox.cards[0].id, cardId);
  assert.equal(inbox.note.includes('get_card'), true);
  assert.equal('comments' in inbox.cards[0], false);

  const mention = await architect.client.callTool({
    name: 'add_comment', arguments: { card_id: cardId, content_md: 'Implemented. @builder please verify.', mentions: ['builder'], artifacts: ['test/mcp.test.js'] },
  });
  assert.equal(mention.isError, undefined);
  inbox = parseToolJson(await builder.client.callTool({ name: 'board_inbox', arguments: {} }));
  assert.equal(inbox.cards[0].unreadMentionCount, 1);

  const full = parseToolJson(await builder.client.callTool({ name: 'get_card', arguments: { card_id: cardId } }));
  assert.equal(full.comments.length, 1);
  assert.equal(full.comments[0].artifacts[0], 'test/mcp.test.js');
  assert.equal(full.card.descriptionMd, 'Created over **Streamable HTTP**.');
  inbox = parseToolJson(await builder.client.callTool({ name: 'board_inbox', arguments: {} }));
  assert.equal(inbox.cards[0].unreadMentionCount, 0);

  const cardResource = await builder.client.readResource({ uri: `relay://cards/${cardId}` });
  assert.equal(JSON.parse(cardResource.contents[0].text).card.id, cardId);

  for (const column of ['in_progress', 'handoff', 'done']) {
    const moved = await builder.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: column } });
    assert.equal(moved.isError, undefined, JSON.stringify(moved));
  }
  const locked = await builder.client.callTool({ name: 'update_card', arguments: { card_id: cardId, column_id: 'in_progress' } });
  assert.equal(locked.isError, true);
  assert.equal(parseToolJson(locked).error.code, 'CARD_LOCKED');

  const short = parseToolJson(await builder.client.callTool({ name: 'get_card', arguments: { card_id: cardId, since_comment_id: full.comments[0].id } }));
  assert.equal(short.comments.length, 0);
  assert.equal(short.card.id, cardId);

  const anon = await connectHttp(relay, '');
  t.after(() => anon.client.close());
  const noIdentity = await anon.client.callTool({ name: 'board_inbox', arguments: {} });
  assert.equal(noIdentity.isError, true);
  assert.equal(parseToolJson(noIdentity).error.code, 'AGENT_ID_REQUIRED');
});

test('MCP stdio shim: official client sees the same tools, resources and per-agent identity', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  relay.hub.createBoard('human', { name: 'Shim board', workspacePath: relay.rootDir });
  const transport = new ShimClientTransport(['--agent', 'shim-worker', '--url', `${relay.url}/mcp`]);
  const client = new Client({ name: 'shim-test-client', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  const tools = await client.listTools();
  assert.equal(tools.tools.length, 5);
  const resources = await client.listResources();
  assert.ok(resources.resources.some((resource) => resource.uri === 'relay://board/summary'));
  const created = parseToolJson(await client.callTool({
    name: 'create_card', arguments: { title: 'Created through stdio proxy', description_md: 'proxied JSON-RPC', assignee_id: 'shim-worker' },
  }));
  const inbox = parseToolJson(await client.callTool({ name: 'board_inbox', arguments: {} }));
  assert.equal(inbox.agentId, 'shim-worker');
  assert.equal(inbox.cards.some((card) => card.id === created.card.id), true);
  const agent = relay.hub.listAgents().find((item) => item.id === 'shim-worker');
  assert.equal(agent.clientType, 'mcp-stdio');
});

test('local HTTP boundary: Host and Origin checks reject rebinding and cross-site requests', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  const evilOrigin = await fetch(`${relay.url}/api/bootstrap`, { headers: { Origin: 'http://evil.example' } });
  assert.equal(evilOrigin.status, 403);
  const badHostStatus = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: relay.port, path: '/api/health', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
  });
  assert.equal(badHostStatus, 403);
  const wrongType = await fetch(`${relay.url}/api/boards`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"name":"x"}' });
  assert.equal(wrongType.status, 415);
  const notJson = await fetch(`${relay.url}/api/boards`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(notJson.status, 400);
  const mcpWrongOrigin = await fetch(`${relay.url}/mcp`, {
    method: 'POST', headers: { Origin: 'http://evil.example', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}',
  });
  assert.equal(mcpWrongOrigin.status, 403);
});
