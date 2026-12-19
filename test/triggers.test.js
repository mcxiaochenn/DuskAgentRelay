import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';

import { PROJECT_ROOT } from '../src/server.js';
import { TriggerEngine } from '../src/triggers/engine.js';
import { readTailFile } from '../src/triggers/executors.js';
import { addTestAgents, createTestHub } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';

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
    url: 'http://127.0.0.1:' + port + '/hook',
    failUrl: 'http://127.0.0.1:' + port + '/fail',
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); }),
  };
}

function cliConfig(fixture, args = [], timeoutSec = 8) {
  return {
    mode: 'cli', enabled: true, cooldownSec: 0,
    config: {
      program: process.execPath,
      args: [path.join(PROJECT_ROOT, 'test', 'fixtures', fixture), ...args],
      cwd: PROJECT_ROOT, timeoutSec,
    },
  };
}

test('webhook: @mention sends signed room-message payload, logs success and counts a room hop', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'Webhook Room', topic: 'Signed delivery', maxHops: 3 });
  const saved = ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, config: { url: receiver.url, timeoutSec: 5 },
  });
  assert.match(saved.revealedSecret, /^[0-9a-f]{48}$/);
  assert.equal(saved.trigger.hasSecret, true);
  assert.equal('secret' in saved.trigger.config, false);
  assert.equal('maxHops' in saved.trigger, false);

  const sent = ctx.hub.sendMessage('architect', room.id, {
    contentMd: '@Builder please pick this up.', mentions: ['builder'], artifacts: ['src/triggers/engine.js'],
  });
  assert.equal(sent.triggerResults.length, 1);
  assert.equal(sent.triggerResults[0].status, 'queued');
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);
  await ctx.engine.waitForIdle();

  assert.equal(receiver.requests.length, 1);
  const delivery = receiver.requests[0];
  assert.equal(delivery.url, '/hook');
  const event = JSON.parse(delivery.body);
  assert.equal(event.event, 'message.mentioned');
  assert.equal(event.roomId, room.id);
  assert.equal(event.roomName, 'Webhook Room');
  assert.equal(event.messageId, sent.message.id);
  assert.equal(event.agentId, 'builder');
  assert.equal(event.authorId, 'architect');
  assert.equal(event.authorName, 'Architect');
  assert.equal(event.reason, 'mentioned');
  assert.equal(event.triggerLogId, sent.triggerLogIds[0]);
  assert.match(event.contentPreview, /@Builder please pick this up/);
  assert.match(event.prompt, /read_messages/);
  assert.match(event.prompt, /send_message/);
  assert.equal(event.workspacePath, PROJECT_ROOT);
  const timestamp = delivery.headers['x-dusk-timestamp'];
  const signature = createHmac('sha256', saved.revealedSecret).update(timestamp + '.' + delivery.body).digest('hex');
  assert.equal(delivery.headers['x-dusk-signature'], 'sha256=' + signature);
  assert.equal(delivery.headers['x-dusk-event'], 'message.mentioned');

  const log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'success');
  assert.equal(log.agentId, 'builder');
  assert.equal(log.roomId, room.id);
  assert.equal(log.roomName, 'Webhook Room');
  assert.equal(log.messageId, sent.message.id);
  assert.equal(log.mode, 'webhook');
  assert.match(log.stdoutTail, /"ok":true/);
  assert.equal(log.messageAuthorId, 'architect');

  const kept = ctx.hub.updateTrigger('human', 'builder', { mode: 'webhook', enabled: true, cooldownSec: 6, config: { url: receiver.url, timeoutSec: 5 } });
  assert.equal(kept.revealedSecret, undefined);
  assert.equal(kept.trigger.hasSecret, true);
  assert.equal(kept.trigger.cooldownSec, 6);
  assert.equal(JSON.stringify(ctx.hub.listTriggers()).includes(saved.revealedSecret), false);
  const rotated = ctx.hub.updateTrigger('human', 'builder', { mode: 'webhook', enabled: true, cooldownSec: 6, config: { url: receiver.url, timeoutSec: 5, rotateSecret: true } });
  assert.match(rotated.revealedSecret, /^[0-9a-f]{48}$/);
  assert.notEqual(rotated.revealedSecret, saved.revealedSecret);
  assert.equal(ctx.db.prepare('SELECT config_json FROM triggers WHERE agent_id = ?').get('builder').config_json.includes(rotated.revealedSecret), true);
});

test('webhook: reply_to_id wakes the replied-to Agent with message.replied even without an @mention', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'Reply Webhook Room', topic: 'Quote replies wake too', maxHops: 3 });
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, config: { url: receiver.url, timeoutSec: 5 },
  });

  const question = ctx.hub.sendMessage('builder', room.id, { contentMd: '我把问题放这里了。' }).message;
  const sent = ctx.hub.sendMessage('architect', room.id, { contentMd: '只引用回复，不写 at 符号。', replyToId: question.id });
  assert.equal(sent.message.replyToId, question.id);
  assert.equal(sent.message.replyTo.authorId, 'builder');
  assert.deepEqual(sent.message.mentions, []);
  assert.equal(sent.triggerResults.length, 1);
  assert.equal(sent.triggerResults[0].status, 'queued');
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);
  await ctx.engine.waitForIdle();

  assert.equal(receiver.requests.length, 1);
  const delivery = receiver.requests[0];
  const event = JSON.parse(delivery.body);
  assert.equal(event.event, 'message.replied');
  assert.equal(event.reason, 'replied');
  assert.equal(event.agentId, 'builder');
  assert.equal(event.messageId, sent.message.id);
  assert.equal(delivery.headers['x-dusk-event'], 'message.replied');
  assert.match(event.prompt, /引用了你的消息/);
  assert.doesNotMatch(event.prompt, /@ 了你/);
  assert.equal(event.prompt.includes('mentions=["对方agent_id"]'), false, 'reply prompt should not force an @mention');
  const log = ctx.hub.listLogs().find((item) => item.id === sent.triggerLogIds[0]);
  assert.equal(log.reason, 'replied');
  assert.equal(log.status, 'success');
});

test('reply_to_id + mentions to the same Agent wakes once and keeps mentioned precedence', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'Deduplicated Wake Room', maxHops: 3 });
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, config: { url: receiver.url, timeoutSec: 5 },
  });
  const question = ctx.hub.sendMessage('builder', room.id, { contentMd: '请在这里回复我。' }).message;
  const sent = ctx.hub.sendMessage('architect', room.id, {
    contentMd: '@Builder 这条既点名又引用。', mentions: ['builder'], replyToId: question.id,
  });
  assert.equal(sent.triggerResults.length, 1);
  assert.equal(sent.triggerResults[0].status, 'queued');
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);
  await ctx.engine.waitForIdle();
  assert.equal(receiver.requests.length, 1);
  const event = JSON.parse(receiver.requests[0].body);
  assert.equal(event.event, 'message.mentioned');
  assert.equal(event.reason, 'mentioned');
  assert.match(event.prompt, /@ 了你/);
});

test('reply_to_id unions with explicit mentions for other Agents and they share one room hop', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder', 'reviewer']);
  const room = ctx.hub.createRoom('human', { name: 'Mixed Targets Room', maxHops: 3 });
  for (const agentId of ['builder', 'reviewer']) {
    ctx.hub.updateTrigger('human', agentId, {
      mode: 'webhook', enabled: true, cooldownSec: 0, config: { url: receiver.url, timeoutSec: 5 },
    });
  }
  const question = ctx.hub.sendMessage('builder', room.id, { contentMd: 'Builder 的问题。' }).message;
  const sent = ctx.hub.sendMessage('architect', room.id, {
    contentMd: '@Reviewer 请复核，同时这条引用回复 Builder。', mentions: ['reviewer'], replyToId: question.id,
  });
  assert.equal(sent.triggerResults.length, 2);
  assert.deepEqual(sent.triggerResults.map((item) => item.status), ['queued', 'queued']);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1, 'all targets from one message share one hop');
  await ctx.engine.waitForIdle();
  assert.equal(receiver.requests.length, 2);
  const events = receiver.requests.map((item) => JSON.parse(item.body));
  const reviewerEvent = events.find((event) => event.agentId === 'reviewer');
  const builderEvent = events.find((event) => event.agentId === 'builder');
  assert.equal(reviewerEvent.event, 'message.mentioned');
  assert.equal(reviewerEvent.reason, 'mentioned');
  assert.equal(builderEvent.event, 'message.replied');
  assert.equal(builderEvent.reason, 'replied');
});

test('reply_to_id ignores self, reserved authors, and Agents with disabled triggers', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder', 'reviewer']);
  const room = ctx.hub.createRoom('human', { name: 'Ignored Reply Targets Room', maxHops: 3 });
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 0, config: { url: 'http://127.0.0.1:9/unused', timeoutSec: 1 },
  });

  const own = ctx.hub.sendMessage('builder', room.id, { contentMd: '给自己的备注。' }).message;
  const selfReply = ctx.hub.sendMessage('builder', room.id, { contentMd: '补充给自己的备注。', replyToId: own.id });
  assert.equal(selfReply.triggerResults.length, 0);

  const humanMessage = ctx.hub.sendMessage('human', room.id, { contentMd: 'Human 的消息。' }).message;
  const replyToHuman = ctx.hub.sendMessage('architect', room.id, { contentMd: '回复 Human，不触发自动唤醒。', replyToId: humanMessage.id });
  assert.equal(replyToHuman.triggerResults.length, 0);

  const manualMessage = ctx.hub.sendMessage('reviewer', room.id, { contentMd: 'Reviewer 的普通消息。' }).message;
  const replyToManual = ctx.hub.sendMessage('architect', room.id, { contentMd: '回复 Reviewer，但它的触发器还是 Manual。', replyToId: manualMessage.id });
  assert.equal(replyToManual.triggerResults.length, 0);

  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.listLogs().length, 0);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 0);
});

test('webhook failure is visible and counts; a second attempt over hop/cooldown trips the room breaker', async (t) => {
  const receiver = await startReceiver();
  t.after(() => receiver.close());
  const ctx = createTestHub({ clock: () => new Date(Date.UTC(2026, 11, 19, 6, 0, 0)) });
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'Breaker Room', maxHops: 1 });
  ctx.hub.updateTrigger('human', 'builder', {
    mode: 'webhook', enabled: true, cooldownSec: 60, config: { url: receiver.failUrl, timeoutSec: 5 },
  });

  ctx.hub.sendMessage('architect', room.id, { contentMd: 'first try @Builder', mentions: ['builder'] });
  await ctx.engine.waitForIdle();
  let log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'failed');
  assert.match(log.errorMsg, /HTTP 500/);
  assert.match(log.stdoutTail, /"ok":false/);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1, 'a dispatched failure still counts toward the room breaker');

  const second = ctx.hub.sendMessage('architect', room.id, { contentMd: 'second try @Builder', mentions: ['builder'] });
  assert.equal(second.triggerResults[0].status, 'blocked');
  await ctx.engine.waitForIdle();
  const blocked = ctx.hub.listLogs()[0];
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.errorMsg, /上限/);
  assert.match(blocked.errorMsg, /冷却/);
  assert.equal(ctx.hub.getRoom(room.id).paused, true);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1, 'a blocked wake does not increment jumps');
  assert.equal(receiver.requests.length, 1, 'blocked wakes never call the webhook');
  const latest = ctx.hub.listMessages(room.id).messages.at(-1);
  assert.equal(latest.authorId, 'system');
  assert.match(latest.contentMd, /自动接力已熔断/);
  assert.match(latest.contentMd, /@Human/);
  assert.match(latest.contentMd, /复位熔断/);
});

test('CLI trigger runs after commit, uses room placeholders, and Human reset clears hop + cooldown immediately', async (t) => {
  const clock = () => new Date(Date.UTC(2026, 11, 19, 7, 0, 0));
  const ctx = createTestHub({ clock });
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'CLI Room', maxHops: 1 });
  ctx.hub.updateTrigger('human', 'builder', {
    ...cliConfig('cli-echo.mjs', ['{room_id}', '{message_id}', '{agent_id}']), cooldownSec: 60,
  });

  const first = ctx.hub.sendMessage('architect', room.id, { contentMd: '@Builder take a look', mentions: ['builder'] });
  await ctx.engine.waitForIdle();
  let log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'success', JSON.stringify(log));
  assert.match(log.stdoutTail, new RegExp('echo room=' + room.id + ' message=' + first.message.id + ' agent=builder'));
  assert.match(log.stderrTail, /echo: completed/);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);

  const second = ctx.hub.sendMessage('architect', room.id, { contentMd: '@Builder again', mentions: ['builder'] });
  assert.equal(second.triggerResults[0].status, 'blocked');
  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.getRoom(room.id).paused, true);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);

  const reset = ctx.hub.resetRoomBreaker('human', room.id);
  assert.equal(reset.hopCount, 0);
  assert.equal(reset.paused, false);
  const retry = ctx.hub.sendMessage('human', room.id, { contentMd: '@Builder we can retry now', mentions: ['builder'] });
  assert.equal(retry.triggerResults[0].status, 'queued');
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1);
  await ctx.engine.waitForIdle();
  const newest = ctx.hub.listLogs()[0];
  assert.equal(newest.status, 'success');
  assert.equal(newest.messageId, retry.message.id);
  assert.match(newest.stdoutTail, new RegExp('echo room=' + room.id));
});

test('one message mentioning two Agents fans out both wakes; cooldown throttles without hard-pausing and is not bypassed by mixed cooldowns', async (t) => {
  let nowMs = Date.UTC(2026, 11, 19, 8, 0, 0);
  const ctx = createTestHub({ clock: () => new Date(nowMs) });
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder', 'reviewer']);
  const room = ctx.hub.createRoom('human', { name: 'Fanout Room', maxHops: 3 });
  ctx.hub.updateTrigger('human', 'builder', { ...cliConfig('cli-echo.mjs', ['{room_id}', '{message_id}', '{agent_id}']), cooldownSec: 0 });
  ctx.hub.updateTrigger('human', 'reviewer', { ...cliConfig('cli-echo.mjs', ['{room_id}', '{message_id}', '{agent_id}']), cooldownSec: 60 });

  const both = ctx.hub.sendMessage('architect', room.id, { contentMd: '@Builder @Reviewer both of you please look', mentions: ['builder', 'reviewer'] });
  assert.deepEqual(both.triggerResults.map((result) => result.status), ['queued', 'queued']);
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 1, 'same-message fan-out uses a single room hop');
  await ctx.engine.waitForIdle();
  const logs = ctx.hub.listLogs();
  assert.equal(logs.length, 2);
  assert.equal(logs.every((log) => log.status === 'success'), true);
  assert.deepEqual(logs.map((log) => log.agentId).sort(), ['builder', 'reviewer']);

  // 10s later: builder has cooldownSec=0 (queued), reviewer has cooldownSec=60 (must still be blocked, NOT bypassed by builder's same-message log)
  nowMs += 10_000;
  const mixed = ctx.hub.sendMessage('architect', room.id, { contentMd: '@Builder @Reviewer quick follow-up', mentions: ['builder', 'reviewer'] });
  assert.deepEqual(mixed.triggerResults.map((result) => result.status), ['queued', 'blocked']);
  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.getRoom(room.id).paused, false, 'cooldown throttling does not hard-pause the room');
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 2);
  const blocked = ctx.hub.listLogs().find((log) => log.status === 'blocked');
  assert.ok(blocked);
  assert.match(blocked.errorMsg, /冷却/);

  // 65s later: cooldown has elapsed, reviewer wakes normally again without Human reset
  nowMs += 65_000;
  const resumed = ctx.hub.sendMessage('architect', room.id, { contentMd: '@Reviewer after cooldown', mentions: ['reviewer'] });
  assert.equal(resumed.triggerResults[0].status, 'queued');
  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 3);
  assert.equal(ctx.hub.getRoom(room.id).paused, false);
});

test('startup recovery marks orphaned queued/running trigger logs as failed and readTailFile stays bounded', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['builder']);
  const trigger = ctx.hub.getTriggerRow('builder');
  ctx.db.prepare("INSERT INTO trigger_logs (room_id, trigger_id, reason, status, fired_at) VALUES ('general', ?, 'mentioned', 'running', ?)").run(trigger.id, ctx.hub.now());
  ctx.db.prepare("INSERT INTO trigger_logs (room_id, trigger_id, reason, status, fired_at) VALUES ('general', ?, 'mentioned', 'queued', ?)").run(trigger.id, ctx.hub.now());
  new TriggerEngine({ db: ctx.db, hub: ctx.hub });
  const logs = ctx.hub.listLogs();
  assert.equal(logs.length, 2);
  assert.equal(logs.every((log) => log.status === 'failed' && /重启/.test(log.errorMsg)), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dusk-tail-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const bigFile = path.join(tmpDir, 'big.log');
  fs.writeFileSync(bigFile, 'A'.repeat(200_000) + 'TAIL_MARKER');
  const tail = readTailFile(bigFile, 64);
  assert.equal(tail.length, 64);
  assert.equal(tail.endsWith('TAIL_MARKER'), true);
});

test('CLI: exit code, stderr and timeout are captured in trigger logs', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'worker']);
  const room = ctx.hub.createRoom('human', { name: 'CLI outcomes', maxHops: 10 });

  ctx.hub.updateTrigger('human', 'worker', cliConfig('cli-echo.mjs', ['{room_id}', '{message_id}', '{agent_id}']));
  ctx.hub.sendMessage('architect', room.id, { contentMd: 'echo @Worker', mentions: ['worker'] });
  await ctx.engine.waitForIdle();
  let log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'success', JSON.stringify(log));
  assert.match(log.stdoutTail, /echo room=/);

  ctx.hub.updateTrigger('human', 'worker', cliConfig('cli-fail.mjs'));
  ctx.hub.sendMessage('human', room.id, { contentMd: 'fail @Worker', mentions: ['worker'] });
  await ctx.engine.waitForIdle();
  log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'failed');
  assert.match(log.errorMsg, /退出码 7/);
  assert.match(log.stderrTail, /fixture failed on purpose/);
  assert.match(log.stdoutTail, /starting failing trigger/);

  ctx.hub.updateTrigger('human', 'worker', { ...cliConfig('cli-slow.mjs', [], 1) });
  ctx.hub.sendMessage('human', room.id, { contentMd: 'slow @Worker', mentions: ['worker'] });
  await ctx.engine.waitForIdle();
  log = ctx.hub.listLogs()[0];
  assert.equal(log.status, 'timeout', JSON.stringify(log));
  assert.match(log.errorMsg, /超过 1 秒未结束/);
  assert.match(log.stdoutTail, /slow trigger started/);
  assert.equal(ctx.hub.listLogs().length, 3);
});

test('global pause records a paused log without jump or dispatch; resume never replays old messages', async (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['architect', 'builder']);
  const room = ctx.hub.createRoom('human', { name: 'Paused globally' });
  ctx.hub.updateTrigger('human', 'builder', cliConfig('cli-echo.mjs'));
  assert.equal(ctx.hub.setAutomationPaused('human', true), true);
  const sent = ctx.hub.sendMessage('architect', room.id, { contentMd: 'hold @Builder', mentions: ['builder'] });
  assert.equal(sent.triggerResults[0].status, 'paused');
  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.getRoom(room.id).hopCount, 0);
  assert.equal(ctx.hub.getRoom(room.id).paused, false);
  assert.equal(ctx.hub.listLogs()[0].status, 'paused');
  assert.equal(ctx.hub.listLogs().length, 1);

  assert.equal(ctx.hub.setAutomationPaused('human', false), false);
  assert.equal(ctx.hub.getAutomationPaused(), false);
  await ctx.engine.waitForIdle();
  assert.equal(ctx.hub.listLogs().length, 1, 'unpausing does not replay the skipped wake');
  assert.equal(ctx.hub.listRooms().find((item) => item.id === room.id).hopCount, 0);
  assert.throws(() => ctx.hub.setAutomationPaused('architect', true), (error) => error.code === 'HUMAN_ONLY');
});

test('trigger config rejects non-loopback webhooks and unsafe CLI programs', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['builder']);
  assert.throws(() => ctx.hub.updateTrigger('human', 'builder', { mode: 'webhook', enabled: true, config: { url: 'http://example.com/hook' } }), (error) => error.code === 'TRIGGER_CONFIG_INVALID');
  assert.throws(() => ctx.hub.updateTrigger('human', 'builder', { mode: 'cli', enabled: true, config: { program: 'relative.exe', args: [], cwd: PROJECT_ROOT } }), (error) => error.code === 'TRIGGER_CONFIG_INVALID');
  if (process.platform === 'win32') {
    assert.throws(() => ctx.hub.updateTrigger('human', 'builder', { mode: 'cli', enabled: true, config: { program: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), args: [], cwd: PROJECT_ROOT } }), (error) => error.code === 'TRIGGER_CONFIG_INVALID');
  }
  const manual = ctx.hub.updateTrigger('human', 'builder', { mode: 'manual', enabled: true, cooldownSec: 5 });
  assert.equal(manual.trigger.enabled, false);
  assert.deepEqual(manual.trigger.config, {});
  assert.equal(ctx.hub.listLogs().length, 0);
});
