import { parseJson, truncate } from '../util.js';
import { buildWakePrompt, runCliTrigger, sendWebhookTrigger } from './executors.js';
import { isLoopbackHostname } from './config.js';

const DISPATCHED_STATUSES = "('queued', 'running', 'success', 'failed', 'timeout')";

/**
 * Room-level wake evaluation. It runs synchronously inside the caller's SQLite
 * transaction; any CLI/Webhook I/O happens later in dispatchQueued, after commit.
 */
export class TriggerEngine {
  constructor({ db, hub, clock = () => new Date(), fetchImpl = globalThis.fetch, spawnImpl } = {}) {
    this.db = db;
    this.hub = hub;
    this.clock = clock;
    this.fetchImpl = fetchImpl;
    this.spawnImpl = spawnImpl;
    this.pending = new Set();
    hub.setTriggerEngine(this);
    this._recoverInterruptedLogs();
  }

  _recoverInterruptedLogs() {
    this.db.prepare(
      "UPDATE trigger_logs SET status = 'failed', error_msg = CASE WHEN error_msg = '' THEN '本地服务重启，上次唤醒已中断' ELSE error_msg END WHERE status IN ('queued', 'running')"
    ).run();
  }

  now() { return this.hub.now(); }

  _insertLog({ roomId, messageId, triggerId, reason, status, errorMsg = '' }) {
    const result = this.db.prepare(
      'INSERT INTO trigger_logs (room_id, message_id, trigger_id, reason, status, error_msg, fired_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(roomId, messageId ?? null, triggerId, reason, status, errorMsg, this.now());
    return Number(result.lastInsertRowid);
  }

  _systemMessage(roomId, text) {
    return this.hub._insertSystemMessageInTx(roomId, text, this.now());
  }

  evaluateWake({ roomId, messageId, agentId, reason = 'mentioned' }) {
    const trigger = this.hub.getTriggerRow(agentId);
    if (!trigger || trigger.mode === 'manual' || !trigger.enabled) return null;
    const room = this.hub._requireRoom(roomId);
    const now = this.now();

    if (this.hub.getAutomationPaused()) {
      const logId = this._insertLog({
        roomId, messageId, triggerId: trigger.id, reason, status: 'paused',
        errorMsg: '全局自动触发已暂停，本次唤醒未投递',
      });
      return { logId, status: 'paused', systemMessageId: null, messageId };
    }

    if (room.paused) {
      const logId = this._insertLog({
        roomId, messageId, triggerId: trigger.id, reason, status: 'blocked',
        errorMsg: '群聊「#' + room.name + '」的自动接力已暂停，等待 @Human 发言或点击「复位熔断」',
      });
      return { logId, status: 'blocked', systemMessageId: null, messageId };
    }

    const baseline = this.hub._getRoomResetLogId(roomId);
    const priorInMessage = this.db.prepare(
      'SELECT 1 AS present FROM trigger_logs WHERE room_id = ? AND message_id = ? AND status IN ' + DISPATCHED_STATUSES + ' AND id > ? LIMIT 1'
    ).get(roomId, messageId, baseline);
    const lastAttempt = this.db.prepare(
      'SELECT fired_at, message_id FROM trigger_logs WHERE room_id = ? AND message_id <> ? AND status IN ' + DISPATCHED_STATUSES + ' AND id > ? ORDER BY id DESC LIMIT 1'
    ).get(roomId, messageId, baseline);
    const elapsedMs = lastAttempt ? Math.max(0, Date.parse(now) - Date.parse(lastAttempt.fired_at)) : null;
    const cooldownMs = trigger.cooldown_sec * 1000;
    const coolingDown = lastAttempt != null && elapsedMs < cooldownMs;
    const hopExceeded = !priorInMessage && room.hop_count >= room.max_hops;

    if (hopExceeded) {
      const notes = ['连续 Agent 自动互推达到上限（' + room.hop_count + '/' + room.max_hops + '）'];
      if (coolingDown) notes.push('距上次本房间唤醒仅 ' + Math.floor(elapsedMs / 1000) + ' 秒，仍在 ' + trigger.cooldown_sec + ' 秒冷却期');
      const summary = '自动接力已熔断：' + notes.join('；') + '。已暂停本房间的自动唤醒，等待 @Human 发言或点击「复位熔断」恢复。';
      this.db.prepare('UPDATE rooms SET paused = 1, updated_at = ? WHERE id = ?').run(now, roomId);
      const systemMessageId = this._systemMessage(roomId, summary);
      const logId = this._insertLog({ roomId, messageId, triggerId: trigger.id, reason, status: 'blocked', errorMsg: summary });
      return { logId, status: 'blocked', systemMessageId, messageId };
    }

    if (coolingDown) {
      const summary = '房间冷却限流：距上次本房间唤醒仅 ' + Math.floor(elapsedMs / 1000) + ' 秒，仍在 ' + trigger.cooldown_sec + ' 秒冷却期；本次唤醒已跳过，冷却结束后将自动恢复。';
      const logId = this._insertLog({ roomId, messageId, triggerId: trigger.id, reason, status: 'blocked', errorMsg: summary });
      return { logId, status: 'blocked', systemMessageId: null, messageId };
    }

    if (!priorInMessage) this.db.prepare('UPDATE rooms SET hop_count = hop_count + 1, updated_at = ? WHERE id = ?').run(now, roomId);
    else this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
    const logId = this._insertLog({ roomId, messageId, triggerId: trigger.id, reason, status: 'queued' });
    return { logId, status: 'queued', systemMessageId: null, messageId };
  }

  dispatchQueued(logId) {
    let promise = Promise.resolve().then(() => this._dispatch(logId)).catch((error) => {
      try { this._finish(logId, { status: 'failed', stdoutTail: '', stderrTail: '', error: '触发器内部错误：' + (error?.message || String(error)) }); } catch { /* database already closed */ }
    });
    promise = promise.finally(() => this.pending.delete(promise));
    this.pending.add(promise);
  }

  async waitForIdle() {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  _finish(logId, outcome) {
    try {
      const row = this.hub.getLogRow(logId);
      if (!row) return;
      this.db.prepare('UPDATE trigger_logs SET status = ?, stdout_tail = ?, stderr_tail = ?, error_msg = ?, duration_ms = ? WHERE id = ?').run(
        outcome.status,
        truncate(outcome.stdoutTail ?? '', 8192),
        truncate(outcome.stderrTail ?? '', 8192),
        truncate(outcome.error ?? '', 2000),
        outcome.durationMs ?? 0,
        logId,
      );
      this.hub.emit('event', { type: 'trigger.log', logId, roomId: row.room_id, messageId: row.message_id, status: outcome.status });
    } catch { /* DB already closed during shutdown */ }
  }

  async _dispatch(logId) {
    const log = this.hub.getLogRow(logId);
    if (!log || log.status !== 'queued') return;
    const started = Date.now();
    this.db.prepare("UPDATE trigger_logs SET status = 'running' WHERE id = ?").run(logId);
    this.hub.emit('event', { type: 'trigger.log', logId, roomId: log.room_id, messageId: log.message_id, status: 'running' });

    const trigger = this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(log.trigger_id);
    const room = log ? this.hub._roomRow(log.room_id) : null;
    const message = log.message_id ? this.db.prepare('SELECT * FROM messages WHERE id = ?').get(log.message_id) : null;
    if (!trigger || !room || !message) {
      this._finish(logId, { status: 'failed', stdoutTail: '', stderrTail: '', error: '触发所需的房间或消息已不存在', durationMs: Date.now() - started });
      return;
    }
    const config = parseJson(trigger.config_json, {});
    const author = this.db.prepare('SELECT id, name FROM agents WHERE id = ?').get(message.author_id);
    const prompt = buildWakePrompt({
      roomId: room.id, roomName: room.name, messageId: message.id,
      agentId: log.agent_id, authorName: author?.name || message.author_id, reason: log.reason,
    });
    const payload = {
      agentId: log.agent_id,
      roomId: room.id,
      roomName: room.name,
      roomTopic: room.topic,
      messageId: message.id,
      messageAuthorId: message.author_id,
      messageAuthorName: author?.name || message.author_id,
      authorId: message.author_id,
      authorName: author?.name || message.author_id,
      workspacePath: this.hub.rootDir,
      contentPreview: truncate(message.content_md, 300),
      prompt,
      reason: log.reason,
      timestamp: this.now(),
      triggerLogId: logId,
    };

    let outcome;
    try {
      if (log.mode === 'cli') {
        outcome = await runCliTrigger(config, payload, { spawnImpl: this.spawnImpl });
      } else if (log.mode === 'webhook') {
        let loopbackOk = false;
        try { loopbackOk = isLoopbackHostname(new URL(config.url).hostname); } catch { /* invalid URL */ }
        outcome = loopbackOk
          ? await sendWebhookTrigger(config, payload, { fetchImpl: this.fetchImpl })
          : { status: 'failed', stdoutTail: '', stderrTail: '', error: 'Webhook 地址不是回环地址，已拒绝发送' };
      } else {
        outcome = { status: 'failed', stdoutTail: '', stderrTail: '', error: '不支持的触发模式：' + log.mode };
      }
    } catch (error) {
      outcome = { status: 'failed', stdoutTail: '', stderrTail: '', error: '执行失败：' + (error?.message || String(error)) };
    }
    this._finish(logId, { ...outcome, durationMs: Date.now() - started });
  }
}
