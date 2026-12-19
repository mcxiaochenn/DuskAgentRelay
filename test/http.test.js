import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';

import { PROJECT_ROOT, startRelay } from '../src/server.js';
import { silentLogger, waitUntil, withRelay } from './helpers.js';

async function jsonRequest(url, method = 'GET', body) {
  return fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('HTTP + WS: static console, seeded API flow, trigger secret redaction and realtime events', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;

  let response = await jsonRequest(relay.url + '/');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /DuskAgentRelay/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  response = await jsonRequest(relay.url + '/app.js');
  assert.match(response.headers.get('content-type'), /text\/javascript/);
  assert.equal((await jsonRequest(relay.url + '/package.json')).status, 404);
  assert.ok([403, 404].includes((await jsonRequest(relay.url + '/..%2Fpackage.json')).status));

  let boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.deepEqual(boot.boards, []);
  assert.equal(boot.settings.automationPaused, false);

  const socket = new WebSocket(relay.url.replace('http:', 'ws:') + '/ws', { origin: relay.url });
  const events = [];
  socket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await waitUntil(() => events.some((event) => event.type === 'hello'));
  const denied = new WebSocket(relay.url.replace('http:', 'ws:') + '/ws');
  await new Promise((resolve) => { denied.once('error', resolve); denied.once('close', resolve); });

  response = await jsonRequest(relay.url + '/api/demo/seed', 'POST', {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).seeded, true);
  await waitUntil(() => events.some((event) => event.type === 'board.changed'));

  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.equal(boot.boards.length, 1);
  assert.equal(boot.cards.length, 5);
  assert.equal(boot.agents.some((agent) => agent.id === 'atlas'), true);
  assert.equal(boot.triggers.length, 2);

  response = await jsonRequest(relay.url + '/api/boards', 'POST', { name: '接口验收板' });
  assert.equal(response.status, 201);
  const board = (await response.json()).board;
  assert.equal(board.columns.length, 5);
  assert.equal(board.workspacePath, PROJECT_ROOT);

  response = await jsonRequest(relay.url + '/api/cards', 'POST', {
    boardId: board.id, title: '被接口建出来的卡片', descriptionMd: '## 测试\n\n包含 **Markdown** 与可搜索词：交接说明。',
    assigneeId: 'atlas', priority: 'high', columnId: 'backlog',
  });
  assert.equal(response.status, 201);
  const card = (await response.json()).card;
  assert.equal(card.assigneeId, 'atlas');
  assert.equal(card.hopCount, 0);

  response = await jsonRequest(relay.url + '/api/cards/' + card.id, 'PATCH', { columnId: 'in_progress' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).card.columnId, 'in_progress');

  response = await jsonRequest(relay.url + '/api/cards/' + card.id + '/comments', 'POST', {
    contentMd: 'Human 的交接批示，交给 @atlas 看一眼。', mentions: ['atlas'], artifacts: ['docs/MCP.md'],
  });
  assert.equal(response.status, 201);
  const added = await response.json();
  assert.equal(added.comment.authorId, 'human');
  assert.equal(added.comment.artifacts[0], 'docs/MCP.md');

  const detail = await (await jsonRequest(relay.url + '/api/cards/' + card.id)).json();
  assert.equal(detail.comments.length, 1);
  assert.equal(detail.comments[0].author.name, 'Human');
  assert.match(detail.comments[0].contentMd, /交接/);
  assert.equal(detail.card.hopCount, 0);

  response = await jsonRequest(relay.url + '/api/search?q=' + encodeURIComponent('交接说明'));
  const search = await response.json();
  assert.equal(search.cards.some((hit) => hit.id === card.id), true);
  assert.equal((await (await jsonRequest(relay.url + '/api/search?q=' + encodeURIComponent('看一眼'))).json()).comments.length, 1);

  response = await jsonRequest(relay.url + '/api/agents/atlas', 'PATCH', { name: 'Atlas Prime', role: '总架构' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).agent.name, 'Atlas Prime');

  response = await jsonRequest(relay.url + '/api/triggers/atlas', 'PUT', {
    mode: 'webhook', enabled: false, cooldownSec: 7, maxHops: 3, config: { url: 'http://127.0.0.1:9/hook-not-called', timeoutSec: 2 },
  });
  assert.equal(response.status, 200);
  const configured = await response.json();
  assert.match(configured.revealedSecret, /^[0-9a-f]{48}$/);
  assert.equal(configured.trigger.hasSecret, true);
  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  const exposed = boot.triggers.find((trigger) => trigger.agentId === 'atlas');
  assert.equal(JSON.stringify(boot).includes(configured.revealedSecret), false);
  assert.equal('secret' in exposed.config, false);
  assert.equal(exposed.mode, 'webhook');
  assert.equal(exposed.enabled, false);

  response = await jsonRequest(relay.url + '/api/settings/automation', 'PATCH', { paused: true });
  assert.equal(response.status, 200);
  assert.equal(relay.hub.getAutomationPaused(), true);
  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.equal(boot.settings.automationPaused, true);
  await jsonRequest(relay.url + '/api/settings/automation', 'PATCH', { paused: false });

  response = await jsonRequest(relay.url + '/api/cards/' + card.id + '/reset', 'POST', {});
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'CARD_NOT_BLOCKED');

  socket.close();
});

test('persistence: boards, cards and comments survive a full hub restart', async () => {
  const dataDir = path.join(PROJECT_ROOT, '.data', 'persist-' + Date.now());
  fs.mkdirSync(dataDir, { recursive: true });
  let relay;
  try {
    relay = await startRelay({ port: 0, dataDir, demo: false, logger: silentLogger });
    const board = relay.hub.createBoard('human', { name: '重启还在', workspacePath: PROJECT_ROOT });
    const created = relay.hub.createCard('human', { boardId: board.id, title: '写进磁盘', descriptionMd: '持久化检查' }).card;
    relay.hub.addComment('human', created.id, { contentMd: '这条批示也要还在' });
    relay.hub.setAutomationPaused('human', true);
    await relay.close();
    relay = await startRelay({ port: 0, dataDir, demo: false, logger: silentLogger });
    const boards = relay.hub.listBoards();
    assert.equal(boards.length, 1);
    assert.equal(boards[0].name, '重启还在');
    const detail = relay.hub.getCard(created.id);
    assert.equal(detail.card.title, '写进磁盘');
    assert.equal(detail.comments[0].contentMd, '这条批示也要还在');
    assert.equal(relay.hub.getAutomationPaused(), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'relay.db')), true);
  } finally {
    try { await relay?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('HTTP errors: invalid bodies and missing resources are structured', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;
  let response = await jsonRequest(relay.url + '/api/boards', 'POST', { name: '' });
  assert.equal(response.status, 400);
  let payload = await response.json();
  assert.equal(payload.error.code, 'VALIDATION_ERROR');
  response = await jsonRequest(relay.url + '/api/cards/999');
  assert.equal(response.status, 404);
  payload = await response.json();
  assert.equal(payload.error.code, 'CARD_NOT_FOUND');
  response = await jsonRequest(relay.url + '/api/nope');
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'NOT_FOUND');
  response = await jsonRequest(relay.url + '/api/boards', 'POST', { name: 'x'.repeat(5000) });
  assert.equal(response.status, 400);
});
