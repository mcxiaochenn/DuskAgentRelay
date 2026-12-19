import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createHmac } from 'node:crypto';

import { PROJECT_ROOT } from '../src/server.js';
import { createBoardWithAgents, createTestHub } from './helpers.js';

async function startReceiver() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ url: req.url, headers: req.headers, body });
    const status = req.url === '/fail' ? 500 : 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    requests,
    url: `http://127.0.0.1:${port}/hook`,
    failUrl: `http://127.0.0.1:${port}/fail`,
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}

function configureCli(hub, agentId, fixture, { enabled = true, cooldownSec = 0, maxHops = 5, timeoutSec = 10 } = {}) {
  return hub.updateTrigger('human', agentId, {
    mode: 'cli', enabled, cooldownSec, maxHops,
    config: {
      program: process.execPath,
      args: [path.join(PROJECT_ROOT, 'test', 'fixtures', fixture), '{card_id}', '{agent_id}'],
      cwd: PROJECT_ROOT,
      timeoutSec,
    },
  });
}

test('webhook: assignment delivers signed JSON, logs success, persists hop count', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  const saved = ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, maxHops: 3, config: { url: receiver.url, timeoutSec: 5 },
  });
  assert.match(saved.revealedSecret, /^[0-9a-f]{48}$/);
  assert.equal(saved.trigger.hasSecret, true);
  assert.equal('secret' in saved.trigger.config, false);

  const card = ctx.hub.createCard('human', {
    boardId: board.id, title: 'Hand off by webhook', descriptionMd: 'Do the thing.', assigneeId: 'architect', columnId: 'in_progress',
  }).card;
  const updated = ctx.hub.updateCard('human', card.id, { assigneeId: 'builder' });
  assert.equal(updated.triggerLogIds.length, 1);
  assert.equal(ctx.hub.getCard(card.id).card.hopCount, 1);
  await ctx.engine.waitForIdle();

  assert.equal(receiver.requests.length, 1);
  const delivery = receiver.requests[0];
  const event = JSON.parse(delivery.body);
  assert.equal(event.event, 'card.assigned');
  assert.equal(event.cardId, card.id);
  assert.equal(event.agentId, 'builder');
  assert.equal(event.reason, 'assigned');
  assert.match(event.prompt, /board_inbox/);
  assert.equal(event.workspacePath, PROJECT_ROOT);
  const timestamp = delivery.headers['x-dusk-timestamp'];
  const signature = createHmac('sha256', saved.revealedSecret).update(`${timestamp}.${delivery.body}`).digest('hex');
  assert.equal(delivery.headers['x-dusk-signature'], `sha256=${signature}`);
  assert.equal(delivery.headers['x-dusk-event'], 'card.assigned');

  const log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'success');
  assert.equal(log.agentId, 'builder');
  assert.equal(log.cardId, card.id);
  assert.match(log.stdoutTail, /"ok":true/);
});

test('webhook: non-2xx is logged as failed and never silent', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, maxHops: 5, config: { url: receiver.failUrl, timeoutSec: 5 },
  });
  const card = ctx.hub.createCard('human', { boardId: board.id, title: 'Fail visibly', descriptionMd: '' }).card;
  ctx.hub.updateCard('human', card.id, { assigneeId: 'builder' });
  await ctx.engine.waitForIdle();
  const log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'failed');
  assert.match(log.errorMsg, /HTTP 500/);
  assert.match(log.stdoutTail, /"ok":false/);
  assert.equal(ctx.hub.getCard(card.id).card.hopCount, 1, 'a dispatched failed attempt still counts toward the breaker');
});

test('cooldown and hop limit block to blocked with system comment; human reset clears both', async (t) => {
  let clockMs = Date.UTC(2026, 11, 19, 4, 0, 0);
  const clock = () => new Date(clockMs);
  const ctx = createTestHub({ clock });
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'cli', enabled: true, cooldownSec: 60, maxHops: 1,
    config: { program: process.execPath, args: [path.join(PROJECT_ROOT, 'test', 'fixtures', 'cli-echo.mjs')], cwd: PROJECT_ROOT, timeoutSec: 8 },
  });
  const card = ctx.hub.createCard('human', {
    boardId: board.id, title: 'One hop max', descriptionMd: '', assigneeId: 'architect', columnId: 'in_progress',
  }).card;

  ctx.hub.addComment('architect', card.id, { contentMd: 'builder, take over', mentions: ['builder'] });
  await ctx.engine.waitForIdle();
  let detail = ctx.hub.getCard(card.id);
  assert.equal(detail.card.hopCount, 1);
  assert.equal(detail.card.columnId, 'in_progress');
  assert.equal(ctx.hub.listLogs()[0].status, 'success');

  ctx.hub.addComment('architect', card.id, { contentMd: 'builder, take over again', mentions: ['builder'] });
  detail = ctx.hub.getCard(card.id);
  assert.equal(detail.card.columnId, 'blocked');
  assert.equal(detail.card.hopCount, 1, 'blocked wake does not increment hops');
  const blockedLog = ctx.hub.listLogs()[0];
  assert.equal(blockedLog.status, 'blocked');
  assert.match(blockedLog.errorMsg, /上限/);
  assert.match(detail.comments.at(-1).contentMd, /自动接力已拦截/);
  assert.equal(detail.comments.at(-1).authorId, 'system');

  // Human reset at the same clock instant must clear cooldown immediately.
  ctx.hub.resetCard('human', card.id);
  const reset = ctx.hub.getCard(card.id).card;
  assert.equal(reset.columnId, 'backlog');
  assert.equal(reset.hopCount, 0);
  ctx.hub.addComment('human', card.id, { contentMd: '@builder 现在可以重试', mentions: ['builder'] });
  await ctx.engine.waitForIdle();
  const afterReset = ctx.hub.getCard(card.id).card;
  assert.equal(afterReset.columnId, 'backlog');
  assert.equal(afterReset.hopCount, 1);
  assert.equal(ctx.hub.listLogs()[0].status, 'success');
});

test('global pause records paused without moving the card or incrementing hops', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  configureCli(ctx.hub, 'builder', 'cli-echo.mjs');
  const card = ctx.hub.createCard('human', { boardId: board.id, title: 'Pause the relay', descriptionMd: '', assigneeId: 'architect', columnId: 'handoff' }).card;
  ctx.hub.setAutomationPaused('human', true);
  ctx.hub.updateCard('human', card.id, { assigneeId: 'builder' });
  await ctx.engine.waitForIdle();
  let detail = ctx.hub.getCard(card.id);
  assert.equal(detail.card.columnId, 'handoff');
  assert.equal(detail.card.hopCount, 0);
  assert.equal(ctx.hub.listLogs()[0].status, 'paused');
  assert.equal(ctx.hub.getAutomationPaused(), true);

  ctx.hub.setAutomationPaused('human', false);
  detail = ctx.hub.getCard(card.id);
  assert.equal(detail.card.hopCount, 0, 'resume never auto-replays the skipped wake');
  assert.equal(ctx.hub.listLogs().length, 1);
});

test('CLI trigger: success and non-zero exit are captured with tail and duration', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  configureCli(ctx.hub, 'builder', 'cli-echo.mjs');
  const card = ctx.hub.createCard('human', { boardId: board.id, title: 'CLI success', descriptionMd: '', assigneeId: 'architect' }).card;
  ctx.hub.updateCard('human', card.id, { assigneeId: 'builder' });
  await ctx.engine.waitForIdle();
  let log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'success', JSON.stringify(log));
  assert.match(log.stdoutTail, new RegExp(`echo card=${card.id} agent=builder`));
  assert.match(log.stderrTail, /echo: completed/);
  assert.equal(log.errorMsg, '');

  configureCli(ctx.hub, 'builder', 'cli-fail.mjs');
  const failing = ctx.hub.createCard('human', { boardId: board.id, title: 'CLI failure', descriptionMd: '', assigneeId: 'architect' }).card;
  ctx.hub.updateCard('human', failing.id, { assigneeId: 'builder' });
  await ctx.engine.waitForIdle();
  log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'failed');
  assert.match(log.errorMsg, /退出码 7/);
  assert.match(log.stderrTail, /fixture failed on purpose/);
});

test('CLI trigger: timeout is recorded as timeout and does not hang the hub', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  configureCli(ctx.hub, 'builder', 'cli-slow.mjs', { timeoutSec: 1 });
  const card = ctx.hub.createCard('human', { boardId: board.id, title: 'CLI timeout', descriptionMd: '', assigneeId: 'architect' }).card;
  ctx.hub.updateCard('human', card.id, { assigneeId: 'builder' });
  await ctx.engine.waitForIdle();
  const log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'timeout', JSON.stringify(log));
  assert.match(log.errorMsg, /超过 1 秒/);
  assert.match(log.stdoutTail, /slow trigger started/);
});

test('trigger config rejects non-loopback webhooks and shell-like non-exe programs', () => {
  const ctx = createTestHub();
  const board = createBoardWithAgents(ctx, ['builder']);
  void board;
  assert.throws(() => ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, config: { url: 'http://example.com/hook' },
  }), /回环地址/);
  assert.throws(() => ctx.hub.updateTrigger('human', 'builder', {
    mode: 'cli', enabled: true, config: { program: 'C:\\Windows\\System32\\cmd.exe', args: ['/c', 'echo', 'x'], cwd: PROJECT_ROOT },
  }), /\.exe/);
  assert.throws(() => ctx.hub.updateTrigger('human', 'builder', {
    mode: 'cli', enabled: true, config: { program: process.execPath, args: [], cwd: 'relative/dir' },
  }), /绝对路径/);
  ctx.db.close();
});
