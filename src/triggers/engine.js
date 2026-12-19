import { HUMAN_ID, SYSTEM_ID } from '../constants.js';
import { parseJson, truncate } from '../util.js';
import { buildWakePrompt, runCliTrigger, sendWebhookTrigger } from './executors.js';
import { isLoopbackHostname } from './config.js';

const DISPATCHED_STATUSES = "('queued', 'running', 'success', 'failed', 'timeout')";

/**
 * Trigger evaluation runs synchronously inside the caller's SQLite transaction;
 * I/O is handed to dispatchQueued only after that transaction commits.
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
  }

  now() {
    return this.hub.now();
  }

  _insertLog({ cardId, triggerId, reason, status, errorMsg = '' }) {
    const result = this.db.prepare(`
      INSERT INTO trigger_logs (card_id, trigger_id, reason, status, error_msg, fired_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(cardId, triggerId, reason, status, errorMsg, this.now());
    return Number(result.lastInsertRowid);
  }

  _systemComment(cardId, text) {
    const result = this.db.prepare(`
      INSERT INTO comments (card_id, author_id, content_md, mentions_json, artifacts_json, read_by_json, created_at)
      VALUES (?, ?, ?, '[]', '[]', '{}', ?)
    `).run(cardId, SYSTEM_ID, text, this.now());
    const id = Number(result.lastInsertRowid);
    this.db.prepare('INSERT INTO comments_fts (rowid, content) VALUES (?, ?)').run(id, text);
    return id;
  }

  evaluateWake({ cardId, agentId, reason }) {
    const card = this.hub._requireCard(cardId);
    const trigger = this.hub.getTriggerRow(agentId);
    if (!trigger || trigger.mode === 'manual' || !trigger.enabled) return null;
    if (card.column_id === 'done' || card.column_id === 'blocked') return null;

    const now = this.now();
    if (this.hub.getAutomationPaused()) {
      const logId = this._insertLog({
        cardId, triggerId: trigger.id, reason, status: 'paused',
        errorMsg: '全局自动触发已暂停，本次唤醒未投递',
      });
      return { logId, status: 'paused', systemCommentId: null };
    }

    const lastAttempt = this.db.prepare(`
      SELECT fired_at FROM trigger_logs
      WHERE card_id = ? AND trigger_id = ? AND status IN ${DISPATCHED_STATUSES}
        AND id > ?
      ORDER BY fired_at DESC, id DESC LIMIT 1
    `).get(cardId, trigger.id, card.automation_reset_log_id ?? 0);
    const elapsedMs = lastAttempt ? Math.max(0, Date.parse(now) - Date.parse(lastAttempt.fired_at)) : null;
    const cooldownMs = trigger.cooldown_sec * 1000;
    const coolingDown = elapsedMs != null && elapsedMs < cooldownMs;
    const hopExceeded = card.hop_count >= trigger.max_hops;

    if (coolingDown || hopExceeded) {
      const notes = [];
      if (hopExceeded) notes.push(`连续跳转已达上限（${card.hop_count}/${trigger.max_hops}）`);
      if (coolingDown) notes.push(`距离上次唤醒仅 ${Math.floor(elapsedMs / 1000)} 秒，仍在 ${trigger.cooldown_sec} 秒冷却期`);
      const summary = `自动接力已拦截：${notes.join('；')}。目标 Agent：${agentId}。`;
      this.db.prepare("UPDATE cards SET column_id = 'blocked', updated_at = ? WHERE id = ?").run(now, cardId);
      const systemCommentId = this._systemComment(cardId, `${summary}请 Human 在控制台复位这张卡片。`);
      const logId = this._insertLog({
        cardId, triggerId: trigger.id, reason, status: 'blocked', errorMsg: summary,
      });
      return { logId, status: 'blocked', systemCommentId };
    }

    this.db.prepare('UPDATE cards SET hop_count = hop_count + 1, updated_at = ? WHERE id = ?').run(now, cardId);
    const logId = this._insertLog({ cardId, triggerId: trigger.id, reason, status: 'queued' });
    return { logId, status: 'queued', systemCommentId: null };
  }

  dispatchQueued(logId) {
    let promise = Promise.resolve().then(() => this._dispatch(logId)).catch((error) => {
      try { this._finish(logId, { status: 'failed', stdoutTail: '', stderrTail: '', error: `触发器内部错误：${error?.message || String(error)}` }); } catch { /* database already closed during shutdown */ }
    });
    promise = promise.finally(() => this.pending.delete(promise));
    this.pending.add(promise);
  }

  async waitForIdle() {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  _finish(logId, outcome) {
    const row = this.hub.getLogRow(logId);
    if (!row) return;
    try {
      this.db.prepare(`
      UPDATE trigger_logs SET status = ?, stdout_tail = ?, stderr_tail = ?, error_msg = ?, duration_ms = ? WHERE id = ?
    `).run(
      outcome.status,
      truncate(outcome.stdoutTail ?? '', 8192),
      truncate(outcome.stderrTail ?? '', 8192),
      truncate(outcome.error ?? '', 2000),
      outcome.durationMs ?? 0,
      logId,
    );
      this.hub.emit('event', { type: 'trigger.log', logId, cardId: row.card_id, boardId: this._boardIdForCard(row.card_id), status: outcome.status });
    } catch { /* shutdown race: the child cannot write to a closed local DB */ }
  }

  _boardIdForCard(cardId) {
    return this.db.prepare('SELECT board_id FROM cards WHERE id = ?').get(cardId)?.board_id;
  }

  async _dispatch(logId) {
    const log = this.hub.getLogRow(logId);
    if (!log || log.status !== 'queued') return;
    const started = Date.now();
    this.db.prepare("UPDATE trigger_logs SET status = 'running' WHERE id = ?").run(logId);
    this.hub.emit('event', { type: 'trigger.log', logId, cardId: log.card_id, boardId: this._boardIdForCard(log.card_id), status: 'running' });

    const trigger = this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(log.trigger_id);
    if (!trigger) {
      this._finish(logId, { status: 'failed', error: '触发器已被删除', durationMs: Date.now() - started });
      return;
    }
    const config = parseJson(trigger.config_json, {});
    const card = this.db.prepare('SELECT * FROM cards WHERE id = ?').get(log.card_id);
    const board = this.db.prepare('SELECT * FROM boards WHERE id = ?').get(card.board_id);
    const prompt = buildWakePrompt({ cardId: card.id, title: card.title, agentId: log.agent_id, reason: log.reason });
    const payload = {
      agentId: log.agent_id,
      cardId: card.id,
      boardId: board.id,
      boardName: board.name,
      workspacePath: board.workspace_path,
      cardTitle: card.title,
      columnId: card.column_id,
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
        outcome = { status: 'failed', stdoutTail: '', stderrTail: '', error: `不支持的触发模式：${log.mode}` };
      }
    } catch (error) {
      outcome = { status: 'failed', stdoutTail: '', stderrTail: '', error: `执行失败：${error?.message || String(error)}` };
    }
    this._finish(logId, { ...outcome, durationMs: Date.now() - started });
  }
}
