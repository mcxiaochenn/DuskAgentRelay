import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import {
  AGENT_COLORS,
  AGENT_TRANSITIONS,
  COLUMN_IDS,
  HUMAN_ID,
  LIMITS,
  PRIORITIES,
  RESERVED_AGENT_IDS,
  STANDARD_COLUMNS,
  SYSTEM_ID,
} from '../constants.js';
import { transaction } from '../db/database.js';
import { redactTrigger, validateTriggerConfig, rawTriggerConfig } from '../triggers/config.js';
import {
  AppError,
  cleanInt,
  cleanLongText,
  cleanText,
  escapeLike,
  isHexColor,
  normalizeAgentId,
  nowIso,
  parseCardId,
  parseJson,
  uniqueNormalizedIds,
  validateArtifacts,
} from '../util.js';

function colorForAgent(id) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return AGENT_COLORS[hash % AGENT_COLORS.length];
}

function mapAgent(row) {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    avatarColor: row.avatar_color,
    clientType: row.client_type,
    lastSeenAt: row.last_seen_at,
    builtin: RESERVED_AGENT_IDS.has(row.id),
  };
}

function mapBoard(row) {
  return {
    id: row.id,
    name: row.name,
    workspacePath: row.workspace_path,
    columns: parseJson(row.columns_json, STANDARD_COLUMNS),
    createdAt: row.created_at,
  };
}

function mapCard(row) {
  return {
    id: row.id,
    boardId: row.board_id,
    title: row.title,
    descriptionMd: row.description_md,
    columnId: row.column_id,
    assigneeId: row.assignee_id,
    priority: row.priority,
    hopCount: row.hop_count,
    automationResetAt: row.automation_reset_at,
    automationResetLogId: row.automation_reset_log_id ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    commentCount: row.comment_count ?? 0,
    lastCommentAt: row.last_comment_at ?? null,
    lastCommentBy: row.last_comment_by ?? null,
    lastCommentBody: row.last_comment_body ?? null,
  };
}

function mapComment(row) {
  return {
    id: row.id,
    cardId: row.card_id,
    authorId: row.author_id,
    contentMd: row.content_md,
    mentions: parseJson(row.mentions_json, []),
    artifacts: parseJson(row.artifacts_json, []),
    readBy: parseJson(row.read_by_json, {}),
    createdAt: row.created_at,
    author: row.author_name ? {
      id: row.author_id,
      name: row.author_name,
      role: row.author_role,
      avatarColor: row.author_color,
    } : undefined,
  };
}

function mapTriggerLog(row) {
  return {
    id: row.id,
    cardId: row.card_id,
    triggerId: row.trigger_id,
    agentId: row.agent_id,
    mode: row.mode,
    cardTitle: row.card_title ?? '',
    reason: row.reason,
    status: row.status,
    stdoutTail: row.stdout_tail,
    stderrTail: row.stderr_tail,
    errorMsg: row.error_msg,
    firedAt: row.fired_at,
    durationMs: row.duration_ms,
  };
}

function excerpt(value, length = 180) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= length ? text : text.slice(0, length) + '…';
}

/**
 * Domain layer. Everything that changes persistent collaboration state lives here;
 * HTTP, MCP and the trigger runner share these methods rather than duplicating rules.
 */
export class Hub extends EventEmitter {
  constructor(db, { clock = () => new Date(), rootDir = process.cwd() } = {}) {
    super();
    this.db = db;
    this.clock = clock;
    this.rootDir = path.resolve(rootDir);
    this.engine = null;
    this._ensureBuiltinAgents();
  }

  setTriggerEngine(engine) {
    this.engine = engine;
  }

  now() {
    return nowIso(this.clock);
  }

  _ensureBuiltinAgents() {
    const now = this.now();
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO agents (id, name, role, avatar_color, client_type, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    insert.run(HUMAN_ID, 'Human', '本地操作者', '#0B1411', 'webui', now);
    insert.run(SYSTEM_ID, 'Relay', '熔断与系统记录', '#9A5B2F', 'system', now);
  }

  _agentRow(id) {
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  }

  _requireAgent(id) {
    const row = this._agentRow(id);
    if (!row) throw new AppError(`Agent “${id}” 尚未登记`, { code: 'AGENT_NOT_FOUND', status: 404 });
    return row;
  }

  _requireHuman(actorId) {
    if (actorId !== HUMAN_ID) {
      throw new AppError('这个操作只能由本地 Human 发起', { code: 'HUMAN_ONLY', status: 403 });
    }
  }

  _ensureTriggerRow(agentId) {
    this.db.prepare('INSERT OR IGNORE INTO triggers (agent_id) VALUES (?)').run(agentId);
    return this.db.prepare('SELECT * FROM triggers WHERE agent_id = ?').get(agentId);
  }

  _registerAgentInTx(rawId, { clientType = 'mcp', emit = false } = {}) {
    const id = normalizeAgentId(rawId);
    const now = this.now();
    const existing = this._agentRow(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO agents (id, name, role, avatar_color, client_type, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, id, 'MCP Agent', colorForAgent(id), clientType, now);
      this._ensureTriggerRow(id);
      if (emit) this.emit('event', { type: 'agent.changed', agentId: id });
      return { agent: mapAgent(this._agentRow(id)), created: true };
    }
    this.db.prepare(`
      UPDATE agents SET last_seen_at = ?,
        client_type = CASE WHEN client_type = 'mention' THEN ? ELSE client_type END
      WHERE id = ?
    `).run(now, clientType, id);
    this._ensureTriggerRow(id);
    return { agent: mapAgent(this._agentRow(id)), created: false };
  }

  /** Called by the MCP identity layer. Reserved identities can never enter through this path. */
  registerAgent(rawId, { clientType = 'mcp-http' } = {}) {
    return this._registerAgentInTx(rawId, { clientType, emit: true });
  }

  listAgents() {
    return this.db.prepare(`
      SELECT * FROM agents
      ORDER BY CASE id WHEN 'human' THEN 0 WHEN 'system' THEN 2 ELSE 1 END, name COLLATE NOCASE, id
    `).all().map(mapAgent);
  }

  updateAgent(actorId, rawId, patch) {
    this._requireHuman(actorId);
    const id = normalizeAgentId(rawId, { reserved: true });
    this._requireAgent(id);
    if (!patch || typeof patch !== 'object') throw new AppError('请求体必须是对象');
    const updates = [];
    const params = [];
    if (patch.name !== undefined) {
      const name = cleanText(patch.name, 'name', { required: true, max: 60 });
      updates.push('name = ?'); params.push(name);
    }
    if (patch.role !== undefined) {
      const role = cleanText(patch.role, 'role', { max: 80 });
      updates.push('role = ?'); params.push(role || 'Agent');
    }
    if (patch.avatarColor !== undefined) {
      if (!isHexColor(patch.avatarColor)) throw new AppError('avatarColor 必须是 #RRGGBB', { code: 'VALIDATION_ERROR' });
      updates.push('avatar_color = ?'); params.push(patch.avatarColor.toLowerCase());
    }
    if (updates.length === 0) throw new AppError('没有可更新的 Agent 字段', { code: 'VALIDATION_ERROR' });
    params.push(id);
    this.db.prepare(`UPDATE agents SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    this.emit('event', { type: 'agent.changed', agentId: id });
    return mapAgent(this._agentRow(id));
  }

  _boardRow(id) {
    return this.db.prepare('SELECT * FROM boards WHERE id = ?').get(id);
  }

  _requireBoard(id) {
    const row = this._boardRow(id);
    if (!row) throw new AppError(`看板 #${id} 不存在`, { code: 'BOARD_NOT_FOUND', status: 404 });
    return row;
  }

  listBoards() {
    return this.db.prepare('SELECT * FROM boards ORDER BY id').all().map(mapBoard);
  }

  getBoard(id) {
    return mapBoard(this._requireBoard(id));
  }

  createBoard(actorId, input = {}) {
    this._requireHuman(actorId);
    const name = cleanText(input.name, 'name', { required: true, max: 80 });
    let workspacePath = input.workspacePath;
    if (workspacePath == null || String(workspacePath).trim() === '') {
      workspacePath = this.rootDir;
    } else {
      if (typeof workspacePath !== 'string') throw new AppError('workspacePath 必须是路径字符串');
      workspacePath = path.resolve(this.rootDir, workspacePath.trim());
    }
    let stat;
    try { stat = fs.statSync(workspacePath); } catch {
      throw new AppError(`工作目录不存在：${workspacePath}`, { code: 'WORKSPACE_NOT_FOUND' });
    }
    if (!stat.isDirectory()) throw new AppError('workspacePath 必须是目录', { code: 'WORKSPACE_NOT_FOUND' });
    const now = this.now();
    const result = this.db.prepare(`
      INSERT INTO boards (name, workspace_path, columns_json, created_at) VALUES (?, ?, ?, ?)
    `).run(name, workspacePath, JSON.stringify(STANDARD_COLUMNS), now);
    const boardId = Number(result.lastInsertRowid);
    this.emit('event', { type: 'board.changed', boardId });
    return this.getBoard(boardId);
  }

  _columnsForBoard(boardRow) {
    const columns = parseJson(boardRow.columns_json, STANDARD_COLUMNS);
    return Array.isArray(columns) && columns.length > 0 ? columns : STANDARD_COLUMNS;
  }

  _validateColumn(boardRow, columnId) {
    const columns = this._columnsForBoard(boardRow);
    if (!columns.some((col) => col.id === columnId)) {
      throw new AppError(`列 “${columnId}” 不在这个看板中`, { code: 'COLUMN_NOT_FOUND' });
    }
    return columnId;
  }

  _cardRow(cardId) {
    return this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM comments cm WHERE cm.card_id = c.id) AS comment_count,
        (SELECT MAX(cm.created_at) FROM comments cm WHERE cm.card_id = c.id) AS last_comment_at,
        (SELECT cm.author_id FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_by,
        (SELECT cm.content_md FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_body
      FROM cards c WHERE c.id = ?
    `).get(cardId);
  }

  _requireCard(cardId) {
    const id = parseCardId(cardId);
    const row = this._cardRow(id);
    if (!row) throw new AppError(`卡片 #${id} 不存在`, { code: 'CARD_NOT_FOUND', status: 404 });
    return row;
  }

  listCards() {
    return this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM comments cm WHERE cm.card_id = c.id) AS comment_count,
        (SELECT MAX(cm.created_at) FROM comments cm WHERE cm.card_id = c.id) AS last_comment_at,
        (SELECT cm.author_id FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_by,
        (SELECT cm.content_md FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_body
      FROM cards c ORDER BY c.updated_at DESC, c.id DESC
    `).all().map(mapCard);
  }

  _listCommentRows(cardId) {
    return this.db.prepare(`
      SELECT cm.*, a.name AS author_name, a.role AS author_role, a.avatar_color AS author_color
      FROM comments cm JOIN agents a ON a.id = cm.author_id
      WHERE cm.card_id = ? ORDER BY cm.id ASC
    `).all(cardId);
  }

  listComments(cardId) {
    parseCardId(cardId);
    return this._listCommentRows(cardId).map(mapComment);
  }

  _markReadInTx(cardId, agentId, upToCommentId) {
    const rows = this.db.prepare('SELECT id, read_by_json FROM comments WHERE card_id = ? AND id <= ?').all(cardId, upToCommentId);
    const update = this.db.prepare('UPDATE comments SET read_by_json = ? WHERE id = ?');
    for (const row of rows) {
      const readBy = parseJson(row.read_by_json, {});
      const current = Number.isInteger(readBy[agentId]) ? readBy[agentId] : 0;
      if (upToCommentId > current) {
        readBy[agentId] = upToCommentId;
        update.run(JSON.stringify(readBy), row.id);
      }
    }
  }

  getCard(cardId, { actorId = HUMAN_ID, sinceCommentId = 0, markRead = false } = {}) {
    const id = parseCardId(cardId);
    const since = cleanInt(sinceCommentId ?? 0, 'since_comment_id', { min: 0, fallback: 0 });
    let cardRow = this._requireCard(id);
    let commentRows = this._listCommentRows(id);
    if (since > 0) commentRows = commentRows.filter((row) => row.id > since);
    if (markRead && actorId !== HUMAN_ID && commentRows.length > 0) {
      transaction(this.db, () => {
        this._markReadInTx(id, actorId, commentRows[commentRows.length - 1].id);
      });
      commentRows = commentRows.map((row) => {
        const fresh = this.db.prepare('SELECT read_by_json FROM comments WHERE id = ?').get(row.id);
        return { ...row, read_by_json: fresh.read_by_json };
      });
      cardRow = this._requireCard(id);
    }
    return {
      card: mapCard(cardRow),
      board: mapBoard(this._requireBoard(cardRow.board_id)),
      comments: commentRows.map(mapComment),
    };
  }

  _readMarkerForCard(rows, agentId) {
    let marker = 0;
    for (const row of rows) {
      const readBy = parseJson(row.read_by_json, {});
      if (Number.isInteger(readBy[agentId]) && readBy[agentId] > marker) marker = readBy[agentId];
    }
    return marker;
  }

  getInbox(agentId, { boardId } = {}) {
    this._requireAgent(agentId);
    let board = null;
    if (boardId != null) {
      board = this._requireBoard(boardId);
    }
    const cards = this.db.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM comments cm WHERE cm.card_id = c.id) AS comment_count,
        (SELECT MAX(cm.created_at) FROM comments cm WHERE cm.card_id = c.id) AS last_comment_at,
        (SELECT cm.author_id FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_by,
        (SELECT cm.content_md FROM comments cm WHERE cm.card_id = c.id ORDER BY cm.id DESC LIMIT 1) AS last_comment_body
      FROM cards c
      WHERE c.assignee_id = ? AND c.column_id <> 'done' ${board ? 'AND c.board_id = ?' : ''}
      ORDER BY CASE c.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, c.updated_at DESC
    `).all(...(board ? [agentId, board.id] : [agentId]));
    return {
      agentId,
      boardId: board ? board.id : null,
      cards: cards.map((row) => {
        const commentRows = this._listCommentRows(row.id);
        const marker = this._readMarkerForCard(commentRows, agentId);
        const unread = commentRows.filter((comment) => {
          if (comment.id <= marker) return false;
          return parseJson(comment.mentions_json, []).includes(agentId);
        });
        return {
          ...mapCard(row),
          unreadMentionCount: unread.length,
          unreadMentions: unread.slice(-3).map((comment) => ({
            commentId: comment.id,
            authorId: comment.author_id,
            createdAt: comment.created_at,
            snippet: excerpt(comment.content_md, 160),
          })),
        };
      }),
    };
  }

  _normalizeAssignee(value) {
    if (value == null || value === '') return null;
    const id = normalizeAgentId(value, { field: 'assignee_id', reserved: true });
    if (id === SYSTEM_ID) throw new AppError('不能把卡片指派给 Relay 系统身份', { code: 'VALIDATION_ERROR' });
    return id;
  }

  _validatePriority(value) {
    if (!PRIORITIES.includes(value)) {
      throw new AppError(`priority 只能是 ${PRIORITIES.join(' / ')}`, { code: 'VALIDATION_ERROR' });
    }
    return value;
  }

  createCard(actorId, input = {}) {
    this._requireAgent(actorId);
    let boardRow;
    if (input.boardId != null) boardRow = this._requireBoard(input.boardId);
    else boardRow = this.db.prepare('SELECT * FROM boards ORDER BY id LIMIT 1').get();
    if (!boardRow) throw new AppError('请先创建一个看板', { code: 'NO_BOARD', status: 409 });
    const title = cleanText(input.title, 'title', { required: true, max: LIMITS.title });
    const descriptionMd = input.descriptionMd == null ? '' : cleanLongText(input.descriptionMd, 'description_md', LIMITS.description);
    const columnId = input.columnId == null ? 'backlog' : this._validateColumn(boardRow, input.columnId);
    const assigneeId = this._normalizeAssignee(input.assigneeId);
    if (assigneeId && assigneeId !== HUMAN_ID && !this._agentRow(assigneeId)) {
      this._registerAgentInTx(assigneeId, { clientType: 'mention' });
    }
    const priority = this._validatePriority(input.priority ?? 'normal');
    const now = this.now();
    const result = this.db.prepare(`
      INSERT INTO cards (board_id, title, description_md, column_id, assignee_id, priority, hop_count, automation_reset_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
    `).run(boardRow.id, title, descriptionMd, columnId, assigneeId, priority, now, now);
    const cardId = Number(result.lastInsertRowid);
    this.emit('event', { type: 'card.changed', cardId, boardId: boardRow.id });
    return this.getCard(cardId);
  }

  _afterTriggerEvaluations(evaluations, { cardId, boardId }) {
    for (const item of evaluations.filter(Boolean)) {
      this.emit('event', { type: 'trigger.log', logId: item.logId, cardId, boardId, status: item.status });
      if (item.systemCommentId) {
        this.emit('event', { type: 'comment.created', cardId, boardId, commentId: item.systemCommentId });
      }
      if (item.status === 'queued' && this.engine) {
        this.engine.dispatchQueued(item.logId);
      }
    }
  }

  _maxTriggerLogId(cardId) {
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM trigger_logs WHERE card_id = ?').get(cardId).id);
  }

  updateCard(actorId, cardId, patch = {}) {
    this._requireAgent(actorId);
    const input = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined));
    const allowed = new Set(['title', 'descriptionMd', 'columnId', 'assigneeId', 'priority']);
    for (const key of Object.keys(input)) {
      if (!allowed.has(key)) throw new AppError(`不支持的更新字段：${key}`, { code: 'VALIDATION_ERROR' });
    }
    if (Object.keys(input).length === 0) throw new AppError('至少提供一个要更新的字段', { code: 'VALIDATION_ERROR' });
    if (actorId !== HUMAN_ID && ('title' in input || 'descriptionMd' in input)) {
      throw new AppError('MCP Agent 只能更改列、负责人和优先级', { code: 'FORBIDDEN_FIELD', status: 403 });
    }
    const id = parseCardId(cardId);
    let createdMentions = [];
    let evaluations = [];
    let boardId;

    transaction(this.db, () => {
      const current = this._requireCard(id);
      const board = this._requireBoard(current.board_id);
      boardId = board.id;
      if (actorId !== HUMAN_ID && (current.column_id === 'blocked' || current.column_id === 'done')) {
        throw new AppError('处于待人工或已完成列的卡片只能由 Human 操作', { code: 'CARD_LOCKED', status: 409 });
      }
      const now = this.now();
      const changes = {};
      let hopCount = current.hop_count;
      let resetAt = current.automation_reset_at;

      if ('title' in input) {
        changes.title = cleanText(input.title, 'title', { required: true, max: LIMITS.title });
      }
      if ('descriptionMd' in input) {
        changes.description_md = input.descriptionMd == null ? '' : cleanLongText(input.descriptionMd, 'description_md', LIMITS.description);
      }
      if ('columnId' in input) {
        const newColumn = this._validateColumn(board, input.columnId);
        if (newColumn !== current.column_id) {
          if (actorId !== HUMAN_ID && !(AGENT_TRANSITIONS[current.column_id] ?? []).includes(newColumn)) {
            throw new AppError(`Agent 不能把卡片从 “${current.column_id}” 移到 “${newColumn}”`, {
              code: 'ILLEGAL_TRANSITION', status: 409,
            });
          }
          changes.column_id = newColumn;
        } else if (actorId !== HUMAN_ID) {
          changes.column_id = newColumn;
        }
      }
      if ('assigneeId' in input) {
        const nextAssignee = this._normalizeAssignee(input.assigneeId);
        if (nextAssignee && nextAssignee !== HUMAN_ID && !this._agentRow(nextAssignee)) {
          const registered = this._registerAgentInTx(nextAssignee, { clientType: 'mention' });
          if (registered.created) createdMentions.push(nextAssignee);
        }
        changes.assignee_id = nextAssignee;
      }
      if ('priority' in input) changes.priority = this._validatePriority(input.priority);

      const newColumn = changes.column_id ?? current.column_id;
      const newAssignee = 'assignee_id' in changes ? changes.assignee_id : current.assignee_id;
      const oldAssignee = current.assignee_id;
      const movedColumn = 'column_id' in changes && changes.column_id !== current.column_id;
      const changedAssignee = 'assignee_id' in changes && changes.assignee_id !== oldAssignee;
      const humanIntervention = actorId === HUMAN_ID && (('column_id' in changes && movedColumn) || 'assignee_id' in changes);

      if (humanIntervention) {
        hopCount = 0;
        resetAt = now;
        changes.hop_count = 0;
        changes.automation_reset_at = resetAt;
        changes.automation_reset_log_id = this._maxTriggerLogId(id);
      }
      if (newColumn === 'done') {
        hopCount = 0;
        changes.hop_count = 0;
      }

      const keys = Object.keys(changes);
      if (keys.length > 0) {
        this.db.prepare(`UPDATE cards SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .run(...keys.map((key) => changes[key]), now, id);
      } else {
        this.db.prepare('UPDATE cards SET updated_at = ? WHERE id = ?').run(now, id);
      }

      if (changedAssignee && newAssignee && newAssignee !== HUMAN_ID && newAssignee !== SYSTEM_ID && newAssignee !== actorId && this.engine) {
        if (newColumn !== 'done' && newColumn !== 'blocked') {
          const fresh = this._requireCard(id);
          const wake = this.engine.evaluateWake({ cardId: id, agentId: newAssignee, reason: 'assigned' });
          if (wake) evaluations.push(wake);
        }
      }
    });

    for (const id of createdMentions) this.emit('event', { type: 'agent.changed', agentId: id });
    this.emit('event', { type: 'card.changed', cardId: id, boardId });
    this._afterTriggerEvaluations(evaluations, { cardId: id, boardId });
    return { ...this.getCard(id), triggerLogIds: evaluations.filter(Boolean).map((item) => item.logId) };
  }

  addComment(actorId, cardId, input = {}) {
    this._requireAgent(actorId);
    const id = parseCardId(cardId);
    const contentMd = cleanLongText(input.contentMd, 'content_md', LIMITS.comment);
    if (contentMd.trim().length === 0) throw new AppError('留言不能为空', { code: 'VALIDATION_ERROR' });
    const mentions = uniqueNormalizedIds(input.mentions, 'mentions', LIMITS.mentions, { allowReserved: true });
    if (mentions.includes(SYSTEM_ID)) throw new AppError('不能 @ Relay 系统身份', { code: 'VALIDATION_ERROR' });
    const artifacts = validateArtifacts(input.artifacts);
    const createdMentions = [];
    const evaluations = [];
    let boardId;
    let commentId;

    transaction(this.db, () => {
      const card = this._requireCard(id);
      boardId = card.board_id;
      const now = this.now();
      for (const mention of mentions) {
        if (mention !== HUMAN_ID && !this._agentRow(mention)) {
          this._registerAgentInTx(mention, { clientType: 'mention' });
          createdMentions.push(mention);
        }
      }
      if (actorId === HUMAN_ID) {
        this.db.prepare('UPDATE cards SET hop_count = 0, automation_reset_at = ?, automation_reset_log_id = ?, updated_at = ? WHERE id = ?')
          .run(now, this._maxTriggerLogId(id), now, id);
      } else {
        this.db.prepare('UPDATE cards SET updated_at = ? WHERE id = ?').run(now, id);
      }
      const result = this.db.prepare(`
        INSERT INTO comments (card_id, author_id, content_md, mentions_json, artifacts_json, read_by_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, actorId, contentMd, JSON.stringify(mentions), JSON.stringify(artifacts), JSON.stringify({ [actorId]: 0 }), now);
      commentId = Number(result.lastInsertRowid);
      this.db.prepare('UPDATE comments SET read_by_json = ? WHERE id = ?')
        .run(JSON.stringify({ [actorId]: commentId }), commentId);
      this.db.prepare('INSERT INTO comments_fts (rowid, content) VALUES (?, ?)').run(commentId, contentMd);

      if (this.engine) {
        const fresh = this._requireCard(id);
        if (fresh.column_id !== 'done' && fresh.column_id !== 'blocked') {
          for (const target of [...new Set(mentions)]) {
            if (target === HUMAN_ID || target === SYSTEM_ID || target === actorId) continue;
            const wake = this.engine.evaluateWake({ cardId: id, agentId: target, reason: 'mentioned' });
            if (wake) evaluations.push(wake);
            if (wake && wake.status === 'blocked') break;
          }
        }
      }
    });

    for (const agentId of createdMentions) this.emit('event', { type: 'agent.changed', agentId });
    this.emit('event', { type: 'comment.created', cardId: id, boardId, commentId });
    this.emit('event', { type: 'card.changed', cardId: id, boardId });
    this._afterTriggerEvaluations(evaluations, { cardId: id, boardId });
    return {
      comment: mapComment(this._listCommentRows(id).find((row) => row.id === commentId)),
      triggerLogIds: evaluations.filter(Boolean).map((item) => item.logId),
      triggerResults: evaluations.filter(Boolean),
    };
  }

  resetCard(actorId, cardId) {
    this._requireHuman(actorId);
    const id = parseCardId(cardId);
    let commentId;
    let boardId;
    transaction(this.db, () => {
      const card = this._requireCard(id);
      boardId = card.board_id;
      if (card.column_id !== 'blocked') {
        throw new AppError('只有处于待人工列的卡片需要复位', { code: 'CARD_NOT_BLOCKED', status: 409 });
      }
      const now = this.now();
      this.db.prepare(`
        UPDATE cards SET column_id = 'backlog', hop_count = 0, automation_reset_at = ?, automation_reset_log_id = ?, updated_at = ? WHERE id = ?
      `).run(now, this._maxTriggerLogId(id), now, id);
      const result = this.db.prepare(`
        INSERT INTO comments (card_id, author_id, content_md, mentions_json, artifacts_json, read_by_json, created_at)
        VALUES (?, ?, ?, '[]', '[]', '{}', ?)
      `).run(id, SYSTEM_ID, 'Human 已将卡片复位到「待处理」，自动接力计数与冷却窗口重新开始。', now);
      commentId = Number(result.lastInsertRowid);
      this.db.prepare('INSERT INTO comments_fts (rowid, content) VALUES (?, ?)').run(commentId, 'Human 已将卡片复位到「待处理」，自动接力计数与冷却窗口重新开始。');
    });
    this.emit('event', { type: 'comment.created', cardId: id, boardId, commentId });
    this.emit('event', { type: 'card.changed', cardId: id, boardId });
    return this.getCard(id);
  }

  getAutomationPaused() {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'automation_paused'").get();
    return row?.value === 'true';
  }

  setAutomationPaused(actorId, paused) {
    this._requireHuman(actorId);
    if (typeof paused !== 'boolean') throw new AppError('paused 必须是布尔值', { code: 'VALIDATION_ERROR' });
    this.db.prepare(`
      INSERT INTO settings (key, value) VALUES ('automation_paused', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(paused ? 'true' : 'false');
    this.emit('event', { type: 'settings.changed', key: 'automationPaused', value: paused });
    return paused;
  }

  listTriggers() {
    return this.db.prepare(`
      SELECT t.* FROM triggers t JOIN agents a ON a.id = t.agent_id
      WHERE t.agent_id NOT IN ('human', 'system') ORDER BY a.name COLLATE NOCASE, t.agent_id
    `).all().map(redactTrigger);
  }

  getTriggerRow(agentId) {
    return this.db.prepare('SELECT * FROM triggers WHERE agent_id = ?').get(agentId);
  }

  updateTrigger(actorId, rawAgentId, input = {}) {
    this._requireHuman(actorId);
    const agentId = normalizeAgentId(rawAgentId);
    this._requireAgent(agentId);
    const existing = this.getTriggerRow(agentId);
    const oldConfig = existing ? rawTriggerConfig(existing) : {};
    const validated = validateTriggerConfig(input, oldConfig);
    const oldSecret = typeof oldConfig.secret === 'string' ? oldConfig.secret : null;
    const newSecret = validated.config.secret ?? null;
    if (existing) {
      this.db.prepare(`
        UPDATE triggers SET mode = ?, config_json = ?, enabled = ?, cooldown_sec = ?, max_hops = ? WHERE agent_id = ?
      `).run(validated.mode, JSON.stringify(validated.config), validated.enabled ? 1 : 0, validated.cooldownSec, validated.maxHops, agentId);
    } else {
      this.db.prepare(`
        INSERT INTO triggers (agent_id, mode, config_json, enabled, cooldown_sec, max_hops) VALUES (?, ?, ?, ?, ?, ?)
      `).run(agentId, validated.mode, JSON.stringify(validated.config), validated.enabled ? 1 : 0, validated.cooldownSec, validated.maxHops);
    }
    const row = this.getTriggerRow(agentId);
    this.emit('event', { type: 'trigger.changed', agentId });
    return {
      trigger: redactTrigger(row),
      revealedSecret: validated.mode === 'webhook' && newSecret && newSecret !== oldSecret ? newSecret : undefined,
    };
  }

  listLogs({ limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(300, Number.isInteger(limit) ? limit : 100));
    return this.db.prepare(`
      SELECT l.*, t.agent_id, t.mode, c.title AS card_title
      FROM trigger_logs l JOIN triggers t ON t.id = l.trigger_id JOIN cards c ON c.id = l.card_id
      ORDER BY l.id DESC LIMIT ?
    `).all(safeLimit).map(mapTriggerLog);
  }

  getLogRow(logId) {
    return this.db.prepare(`
      SELECT l.*, t.agent_id, t.mode, c.title AS card_title
      FROM trigger_logs l JOIN triggers t ON t.id = l.trigger_id JOIN cards c ON c.id = l.card_id
      WHERE l.id = ?
    `).get(logId);
  }

  _searchComments(query) {
    const text = query.trim();
    const like = `%${escapeLike(text)}%`;
    if ([...text].length >= 3) {
      try {
        const ftsQuery = `"${text.replaceAll('"', '""')}"`;
        return this.db.prepare(`
          SELECT cm.*, a.name AS author_name, a.role AS author_role, a.avatar_color AS author_color, c.title AS card_title
          FROM comments_fts f JOIN comments cm ON cm.id = f.rowid JOIN agents a ON a.id = cm.author_id JOIN cards c ON c.id = cm.card_id
          WHERE comments_fts MATCH ? ORDER BY cm.id DESC LIMIT 20
        `).all(ftsQuery);
      } catch { /* fall back to LIKE for unusual FTS syntax */ }
    }
    return this.db.prepare(`
      SELECT cm.*, a.name AS author_name, a.role AS author_role, a.avatar_color AS author_color, c.title AS card_title
      FROM comments cm JOIN agents a ON a.id = cm.author_id JOIN cards c ON c.id = cm.card_id
      WHERE cm.content_md LIKE ? ESCAPE '\\' ORDER BY cm.id DESC LIMIT 20
    `).all(like);
  }

  search(query) {
    if (typeof query !== 'string') throw new AppError('q 必须是字符串', { code: 'VALIDATION_ERROR' });
    const text = query.trim();
    if (text.length === 0) return { query: '', cards: [], comments: [] };
    if (text.length > LIMITS.search) throw new AppError(`搜索词不能超过 ${LIMITS.search} 个字符`, { code: 'VALIDATION_ERROR' });
    const like = `%${escapeLike(text)}%`;
    const cards = this.db.prepare(`
      SELECT id, board_id, title, column_id, assignee_id, priority, updated_at FROM cards
      WHERE title LIKE ? ESCAPE '\\' OR description_md LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT 12
    `).all(like, like).map((row) => ({
      id: row.id, boardId: row.board_id, title: row.title, columnId: row.column_id,
      assigneeId: row.assignee_id, priority: row.priority, updatedAt: row.updated_at,
    }));
    const comments = this._searchComments(text).map((row) => ({
      commentId: row.id,
      cardId: row.card_id,
      cardTitle: row.card_title,
      authorId: row.author_id,
      authorName: row.author_name,
      snippet: excerpt(row.content_md, 220),
      createdAt: row.created_at,
    }));
    return { query: text, cards, comments };
  }
}
