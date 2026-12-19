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

test('HTTP + WS: Vite SPA, chat REST flow, seeded breaker, realtime events and secret redaction', async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const { relay } = env;

  let response = await jsonRequest(relay.url + '/');
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /DuskAgentRelay/);
  assert.match(response.headers.get('content-security-policy') || '', /default-src 'self'/);
  const assetPath = html.match(/src="(\/assets\/[^\"]+\.js)"/)?.[1];
  assert.ok(assetPath, 'built Vite JS asset should be referenced by index.html');
  response = await jsonRequest(relay.url + assetPath);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  assert.equal((await jsonRequest(relay.url + '/app.js')).status, 404, 'legacy single-file UI is gone');
  assert.equal((await jsonRequest(relay.url + '/package.json')).status, 404);
  assert.ok([403, 404].includes((await jsonRequest(relay.url + '/..%2Fpackage.json')).status));

  let boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.equal(boot.app.version, '0.2.0');
  assert.equal(boot.app.rootDir, PROJECT_ROOT);
  assert.ok(boot.app.shimEntryPath.endsWith('relay-shim.js'));
  assert.deepEqual(boot.rooms.map((room) => room.id), ['general']);
  assert.equal(boot.rooms[0].unreadCount, 0);
  assert.deepEqual(boot.triggers, []);
  assert.deepEqual(boot.logs, []);
  assert.equal(boot.settings.automationPaused, false);
  assert.deepEqual(boot.agents.map((agent) => agent.id).sort(), ['human', 'system']);

  const wsUrl = relay.url.replace(/^http/, 'ws') + '/ws';
  const socket = new WebSocket(wsUrl, { origin: relay.url });
  const events = [];
  socket.on('message', (data) => events.push(JSON.parse(String(data))));
  await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  await waitUntil(() => events.some((event) => event.type === 'hello'));
  const denied = new WebSocket(wsUrl);
  await Promise.race([
    new Promise((resolve) => { denied.once('error', resolve); denied.once('close', resolve); }),
    new Promise((resolve) => setTimeout(resolve, 1200)).then(() => { throw new Error('WS without allowed Origin should be rejected'); }),
  ]);
  denied.terminate();
  t.after(() => { try { socket.close(); } catch { /* ignore */ } });

  response = await jsonRequest(relay.url + '/api/demo/seed', 'POST', {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).seeded, true);
  await waitUntil(() => events.some((event) => event.type === 'room.changed'));
  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.deepEqual(boot.rooms.map((room) => room.id), ['general', 'code-review', 'architecture']);
  assert.equal(boot.agents.some((agent) => agent.id === 'atlas' && agent.name === 'Atlas' && agent.online), true);
  assert.equal(boot.triggers.length, 2);
  assert.equal(boot.triggers.every((trigger) => trigger.mode === 'manual' && !('maxHops' in trigger)), true);
  const seededArchitecture = boot.rooms.find((room) => room.id === 'architecture');
  assert.equal(seededArchitecture.paused, true);
  assert.equal(seededArchitecture.hopCount, 5);
  assert.equal(boot.logs.length, 0);
  assert.equal(boot.rooms.find((room) => room.id === 'general').unreadCount, 1);

  response = await jsonRequest(relay.url + '/api/rooms', 'POST', { name: '接口验收群', topic: 'REST 与 WebSocket 共用同一套消息。', maxHops: 3 });
  assert.equal(response.status, 201);
  const room = (await response.json()).room;
  assert.equal(room.name, '接口验收群');
  assert.equal(room.maxHops, 3);
  assert.equal(room.hopCount, 0);
  assert.notEqual(room.id, 'general');

  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages', 'POST', {
    contentMd: '## 接口验收\n\n**交接说明**：请 @Atlas 看一眼，再按这个 Markdown 在群里回复。',
    mentions: ['atlas'], artifacts: ['docs/MCP.md'],
  });
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.equal(created.message.authorId, 'human');
  assert.equal(created.message.author.name, 'Human');
  assert.deepEqual(created.message.mentions, ['atlas']);
  assert.deepEqual(created.message.artifacts, ['docs/MCP.md']);
  assert.match(created.message.contentMd, /接口验收/);
  await waitUntil(() => events.some((event) => event.type === 'message.created' && event.roomId === room.id && event.messageId === created.message.id));

  let thread = await (await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages?limit=10')).json();
  assert.equal(thread.room.id, room.id);
  assert.equal(thread.messages.some((message) => message.id === created.message.id), true);
  assert.equal(thread.messages.find((message) => message.id === created.message.id).author.role, '本地操作者');

  let search = await (await jsonRequest(relay.url + '/api/search?q=' + encodeURIComponent('交接说明'))).json();
  assert.equal(search.messages.some((hit) => hit.messageId === created.message.id && hit.roomId === room.id), true);
  search = await (await jsonRequest(relay.url + '/api/search?q=' + encodeURIComponent('接口验收'))).json();
  assert.equal(search.rooms.some((hit) => hit.id === room.id), true);
  assert.equal(search.messages.some((hit) => hit.messageId === created.message.id), true);

  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id), 'PATCH', { name: '接口验收 · 已改', topic: '改过的主题', maxHops: 2 });
  assert.equal(response.status, 200);
  const edited = (await response.json()).room;
  assert.equal(edited.name, '接口验收 · 已改');
  assert.equal(edited.topic, '改过的主题');
  assert.equal(edited.maxHops, 2);
  assert.equal(edited.id, room.id);

  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/pause', 'POST', {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).room.paused, true);
  thread = await (await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages?limit=10')).json();
  assert.equal(thread.messages.at(-1).authorId, 'system');
  assert.match(thread.messages.at(-1).contentMd, /暂停/);
  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/reset-breaker', 'POST', {});
  assert.equal(response.status, 200);
  const reset = (await response.json()).room;
  assert.equal(reset.paused, false);
  assert.equal(reset.hopCount, 0);
  thread = await (await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages?limit=10')).json();
  assert.match(thread.messages.at(-1).contentMd, /复位/);

  // Human speech resets the seeded breaker as well (hop count + paused), unlike a system or Agent message.
  response = await jsonRequest(relay.url + '/api/rooms/architecture/messages', 'POST', { contentMd: '@Atlas 已经复位，继续讨论。', mentions: ['atlas'] });
  assert.equal(response.status, 201);
  const afterHuman = await (await jsonRequest(relay.url + '/api/rooms/architecture')).json();
  assert.equal(afterHuman.room.paused, false);
  assert.equal(afterHuman.room.hopCount, 0);

  response = await jsonRequest(relay.url + '/api/agents/atlas', 'PATCH', { name: 'Atlas Prime', role: '总架构' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).agent.name, 'Atlas Prime');
  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages', 'POST', { contentMd: '再次 @Atlas Prime 确认名字。', mentions: ['atlas'] });
  assert.equal(response.status, 201);

  response = await jsonRequest(relay.url + '/api/triggers/atlas', 'PUT', {
    mode: 'webhook', enabled: false, cooldownSec: 7, config: { url: 'http://127.0.0.1:9/hook-not-called', timeoutSec: 2 },
  });
  assert.equal(response.status, 200);
  const configured = await response.json();
  assert.match(configured.revealedSecret, /^[0-9a-f]{48}$/);
  assert.equal(configured.trigger.hasSecret, true);
  assert.equal(configured.trigger.cooldownSec, 7);
  assert.equal('maxHops' in configured.trigger, false);
  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  const exposed = boot.triggers.find((trigger) => trigger.agentId === 'atlas');
  assert.equal(exposed.mode, 'webhook');
  assert.equal(exposed.enabled, false);
  assert.equal(exposed.config.url, 'http://127.0.0.1:9/hook-not-called');
  assert.equal('secret' in exposed.config, false);
  assert.equal(JSON.stringify(boot).includes(configured.revealedSecret), false);

  response = await jsonRequest(relay.url + '/api/settings/automation', 'PATCH', { paused: true });
  assert.equal(response.status, 200);
  assert.equal(relay.hub.getAutomationPaused(), true);
  boot = await (await jsonRequest(relay.url + '/api/bootstrap')).json();
  assert.equal(boot.settings.automationPaused, true);
  await jsonRequest(relay.url + '/api/settings/automation', 'PATCH', { paused: false });

  response = await jsonRequest(relay.url + '/api/rooms/' + encodeURIComponent(room.id) + '/messages', 'POST', { contentMd: '   ' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'VALIDATION_ERROR');
  assert.equal((await jsonRequest(relay.url + '/api/boards')).status, 404);
  assert.equal((await jsonRequest(relay.url + '/api/cards/1')).status, 404);
});

test('persistence: rooms, messages, replies and automation pause survive a full relay restart', async () => {
  const dataRoot = path.join(PROJECT_ROOT, '.data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(dataRoot, 'persist-chat-'));
  let relay;
  try {
    relay = await startRelay({ port: 0, dataDir, demo: false, logger: silentLogger });
    relay.hub.registerAgent('atlas', { clientType: 'mcp-http' });
    const room = relay.hub.createRoom('human', { name: '重启还在', topic: 'SQLite file persistence', maxHops: 4 });
    const first = relay.hub.sendMessage('human', room.id, { contentMd: '这条消息和它引用的上文都要还在。', artifacts: ['README.md'] }).message;
    relay.hub.sendMessage('atlas', room.id, { contentMd: '收到，引用也能读。', replyToId: first.id, mentions: ['human'] });
    relay.hub.setAutomationPaused('human', true);
    await relay.close();
    relay = await startRelay({ port: 0, dataDir, demo: false, logger: silentLogger });
    const rooms = relay.hub.listRooms({ agentId: 'human' });
    assert.equal(rooms.length, 2);
    assert.equal(rooms.find((item) => item.id === room.id).name, '重启还在');
    assert.equal(rooms.find((item) => item.id === room.id).hopCount, 0);
    const messages = relay.hub.listMessages(room.id).messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].contentMd, '这条消息和它引用的上文都要还在。');
    assert.deepEqual(messages[0].artifacts, ['README.md']);
    assert.equal(messages[1].replyTo.id, first.id);
    assert.equal(messages[1].author.name, 'atlas');
    assert.equal(relay.hub.getAutomationPaused(), true);
    assert.equal(fs.existsSync(path.join(dataDir, 'relay.db')), true);
  } finally {
    try { await relay?.close(); } catch { /* ignore */ }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
