import { EventEmitter } from 'node:events';

import {
  AGENT_COLORS,
  DEFAULT_COOLDOWN_SEC,
  DEFAULT_MAX_HOPS,
  GENERAL_ROOM_ID,
  HUMAN_ID,
  LIMITS,
  ONLINE_WINDOW_MS,
  RESERVED_AGENT_IDS,
  SYSTEM_ID,
} from '../constants.js';
import { transaction } from '../db/database.js';
import { rawTriggerConfig, redactTrigger, validateTriggerConfig } from '../triggers/config.js';
import {
  AppError,
  cleanInt,
  cleanLongText,
  cleanText,
  escapeLike,
  isHexColor,
  normalizeAgentId,
  nowIso,
  parseJson,
  uniqueNormalizedIds,
  validateArtifacts,
} from '../util.js';

const MESSAGE_SELECT = [
  'SELECT m.*, a.name AS author_name, a.role AS author_role, a.avatar_color AS author_color,',
  'rm.author_id AS reply_author_id, rm.content_md AS reply_content, ra.name AS reply_author_name',
  'FROM messages m JOIN agents a ON a.id = m.author_id',
  'LEFT JOIN messages rm ON rm.id = m.reply_to_id LEFT JOIN agents ra ON ra.id = rm.author_id',
].join(' ');

function excerpt(value, length = 180) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= length ? text : text.slice(0, length) + '…';
}

function colorForAgent(id) {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return AGENT_COLORS[hash % AGENT_COLORS.length];
}

function positiveId(raw, field = 'message_id') {
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (!Number.isInteger(value) || value <= 0) throw new AppError(field + ' 必须是正整数', { code: 'INVALID_MESSAGE_ID' });
  return value;
}

function mapAgent(row, nowMs) {
  const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  const builtin = RESERVED_AGENT_IDS.has(row.id);
  const online = builtin || (Number.isFinite(seen) && nowMs - seen <= ONLINE_WINDOW_MS);
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    avatarColor: row.avatar_color,
    clientType: row.client_type,
    lastSeenAt: row.last_seen_at,
    builtin,
    online,
  };
}

function mapRoom(row, extra = {}) {
  return {
    id: row.id,
    name: row.name,
    topic: row.topic,
    hopCount: row.hop_count,
    maxHops: row.max_hops,
    paused: Boolean(row.paused),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...extra,
  };
}

function mapMessage(row) {
  return {
    id: row.id,
    roomId: row.room_id,
    authorId: row.author_id,
    replyToId: row.reply_to_id ?? null,
    contentMd: row.content_md,
    mentions: parseJson(row.mentions_json, []),
    artifacts: parseJson(row.artifacts_json, []),
    readBy: parseJson(row.read_by_json, {}),
    createdAt: row.created_at,
    author: row.author_name ? {
      id: row.author_id, name: row.author_name, role: row.author_role, avatarColor: row.author_color,
    } : undefined,
    replyTo: row.reply_to_id ? {
      id: row.reply_to_id,
      authorId: row.reply_author_id,
      authorName: row.reply_author_name || row.reply_author_id || '已删除',
      snippet: excerpt(row.reply_content, 140),
    } : null,
  };
}

function mapLog(row) {
  return {
    id: row.id,
    roomId: row.room_id,
    roomName: row.room_name ?? '',
    messageId: row.message_id ?? null,
    triggerId: row.trigger_id,
    agentId: row.agent_id,
    mode: row.mode,
    reason: row.reason,
    status: row.status,
    stdoutTail: row.stdout_tail,
    stderrTail: row.stderr_tail,
    errorMsg: row.error_msg,
    firedAt: row.fired_at,
    durationMs: row.duration_ms,
    messageSnippet: row.message_body ? excerpt(row.message_body, 150) : '',
    messageAuthorId: row.message_author_id ?? null,
  };
}

/**
 * Domain layer for the room chat: rooms, messages, read receipts, search, trigger
 * configuration and global automation. HTTP, MCP and the trigger runner all use
 * these methods so every transport sees one consistent set of rules.
 */
export class Hub extends EventEmitter {
  constructor(db, { clock = () => new Date(), rootDir = process.cwd() } = {}) {
    super();
    this.db = db;
    this.clock = clock;
    this.rootDir = rootDir;
    this.engine = null;
    this._ensureBuiltinAgents();
    this._ensureAllTriggers();
    this._ensureGeneralRoom();
    this._backfillReadCursors();
  }

  setTriggerEngine(engine) { this.engine = engine; }

  now() { return nowIso(this.clock); }

  nowMs() {
    const value = this.clock();
    return (value instanceof Date ? value : new Date(value)).getTime();
  }

  _getSetting(key) {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  }

  _setSetting(key, value) {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  _ensureBuiltinAgents() {
    const now = this.now();
    const insert = this.db.prepare('INSERT OR IGNORE INTO agents (id, name, role, avatar_color, client_type, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run(HUMAN_ID, 'Human', '本地操作者', '#0B1411', 'webui', now);
    insert.run(SYSTEM_ID, 'Relay', '熔断与系统记录', '#9A5B2F', 'system', now);
  }

  _ensureAllTriggers() {
    const rows = this.db.prepare("SELECT id FROM agents WHERE id NOT IN ('human', 'system')").all();
    for (const row of rows) this._ensureTriggerRow(row.id);
  }

  _ensureGeneralRoom() {
    const now = this.now();
    this.db.prepare(`INSERT OR IGNORE INTO rooms (id, name, topic, hop_count, max_hops, paused, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 0, ?, ?)`)
      .run(GENERAL_ROOM_ID, '大厅', '跨话题同步、上线公告和临时问题；先在这里打个招呼。', DEFAULT_MAX_HOPS, now, now);
  }

  _agentRow(id) { return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id); }

  _requireAgent(id) {
    const row = this._agentRow(id);
    if (!row) throw new AppError(`Agent “${id}” 尚未登记`, { code: 'AGENT_NOT_FOUND', status: 404 });
    return row;
  }

  _requireHuman(actorId) {
    if (actorId !== HUMAN_ID) throw new AppError('这个操作只能由本地 Human 发起', { code: 'HUMAN_ONLY', status: 403 });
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
      this.db.prepare('INSERT INTO agents (id, name, role, avatar_color, client_type, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, id, 'MCP Agent', colorForAgent(id), clientType, now);
      this._ensureTriggerRow(id);
      if (emit) this.emit('event', { type: 'agent.changed', agentId: id });
      return { agent: mapAgent(this._agentRow(id), this.nowMs()), created: true };
    }
    this.db.prepare("UPDATE agents SET last_seen_at = ?, client_type = CASE WHEN client_type = 'mention' THEN ? ELSE client_type END WHERE id = ?")
      .run(now, clientType, id);
    this._ensureTriggerRow(id);
    if (emit) this.emit('event', { type: 'agent.changed', agentId: id });
    return { agent: mapAgent(this._agentRow(id), this.nowMs()), created: false };
  }

  /** Called by MCP identity resolution. Reserved identities cannot enter through this path. */
  registerAgent(rawId, { clientType = 'mcp-http' } = {}) {
    return this._registerAgentInTx(rawId, { clientType, emit: true });
  }

  listAgents() {
    const nowMs = this.nowMs();
    return this.db.prepare("SELECT * FROM agents ORDER BY CASE id WHEN 'human' THEN 0 WHEN 'system' THEN 2 ELSE 1 END, name COLLATE NOCASE, id")
      .all().map((row) => mapAgent(row, nowMs));
  }

  updateAgent(actorId, rawId, patch) {
    this._requireHuman(actorId);
    const id = normalizeAgentId(rawId, { reserved: true });
    this._requireAgent(id);
    if (!patch || typeof patch !== 'object') throw new AppError('请求体必须是对象');
    const updates = [];
    const params = [];
    if (patch.name !== undefined) { updates.push('name = ?'); params.push(cleanText(patch.name, 'name', { required: true, max: 60 })); }
    if (patch.role !== undefined) { updates.push('role = ?'); params.push(cleanText(patch.role, 'role', { max: 80 }) || 'Agent'); }
    if (patch.avatarColor !== undefined) {
      if (!isHexColor(patch.avatarColor)) throw new AppError('avatarColor 必须是 #RRGGBB', { code: 'VALIDATION_ERROR' });
      updates.push('avatar_color = ?'); params.push(patch.avatarColor.toLowerCase());
    }
    if (updates.length === 0) throw new AppError('没有可更新的 Agent 字段', { code: 'VALIDATION_ERROR' });
    params.push(id);
    this.db.prepare(`UPDATE agents SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    this.emit('event', { type: 'agent.changed', agentId: id });
    return mapAgent(this._agentRow(id), this.nowMs());
  }

  /* ---------- rooms ---------- */

  _roomRow(id) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) return undefined;
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  }

  _requireRoom(id) {
    const row = this._roomRow(id);
    if (!row) throw new AppError(`群聊 “#${id}” 不存在`, { code: 'ROOM_NOT_FOUND', status: 404 });
    return row;
  }

  _lastMessagePreview(roomId) {
    const row = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? ORDER BY m.id DESC LIMIT 1').get(roomId);
    if (!row) return null;
    return {
      id: row.id, authorId: row.author_id, authorName: row.author_name || row.author_id,
      snippet: excerpt(row.content_md, 72), createdAt: row.created_at,
    };
  }

  listRooms({ agentId = null } = {}) {
    const rows = this.db.prepare("SELECT * FROM rooms ORDER BY CASE id WHEN 'general' THEN 0 ELSE 1 END, created_at, rowid").all();
    return rows.map((row) => mapRoom(row, {
      unreadCount: agentId ? this._unreadCount(row.id, agentId) : 0,
      lastMessage: this._lastMessagePreview(row.id),
    }));
  }

  getRoom(roomId) {
    return mapRoom(this._requireRoom(roomId));
  }

  _roomIdFor(name) {
    let base = String(name).normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
    if (!base) base = 'room';
    if (base === 'general') base = 'general-chat';
    let candidate = base;
    let suffix = 2;
    while (this._roomRow(candidate)) candidate = base + '-' + suffix++;
    return candidate;
  }

  createRoom(actorId, input = {}) {
    this._requireAgent(actorId);
    const rawName = typeof input.name === 'string' ? input.name.trim().replace(/^#+/, '').trim() : input.name;
    const name = cleanText(rawName, 'name', { required: true, max: LIMITS.roomName });
    const topic = input.topic == null ? '' : cleanLongText(String(input.topic), 'topic', LIMITS.roomTopic).trim();
    const maxHops = cleanInt(input.maxHops ?? input.max_hops, 'maxHops', { min: 1, max: 100, fallback: DEFAULT_MAX_HOPS });
    const id = input.id == null ? this._roomIdFor(name) : String(input.id).trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) throw new AppError('群聊 id 只能包含小写字母、数字、_ 和 -', { code: 'VALIDATION_ERROR' });
    if (this._roomRow(id)) throw new AppError('这个群聊 id 已被占用', { code: 'ROOM_EXISTS', status: 409 });
    const now = this.now();
    this.db.prepare('INSERT INTO rooms (id, name, topic, hop_count, max_hops, paused, created_at, updated_at) VALUES (?, ?, ?, 0, ?, 0, ?, ?)')
      .run(id, name, topic, maxHops, now, now);
    this.emit('event', { type: 'room.changed', roomId: id });
    return this.getRoom(id);
  }

  updateRoom(actorId, roomId, patch = {}) {
    this._requireHuman(actorId);
    const current = this._requireRoom(roomId);
    const input = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined));
    const allowed = new Set(['name', 'topic', 'maxHops']);
    for (const key of Object.keys(input)) if (!allowed.has(key)) throw new AppError('不支持的房间字段：' + key, { code: 'VALIDATION_ERROR' });
    if (Object.keys(input).length === 0) throw new AppError('至少提供一个要更新的房间字段', { code: 'VALIDATION_ERROR' });
    const changes = [];
    const params = [];
    if ('name' in input) {
      const rawName = typeof input.name === 'string' ? input.name.trim().replace(/^#+/, '').trim() : input.name;
      changes.push('name = ?'); params.push(cleanText(rawName, 'name', { required: true, max: LIMITS.roomName }));
    }
    if ('topic' in input) { changes.push('topic = ?'); params.push(cleanLongText(String(input.topic ?? ''), 'topic', LIMITS.roomTopic).trim()); }
    if ('maxHops' in input) { changes.push('max_hops = ?'); params.push(cleanInt(input.maxHops, 'maxHops', { min: 1, max: 100 })); }
    const now = this.now();
    params.push(now, current.id);
    this.db.prepare(`UPDATE rooms SET ${changes.join(', ')}, updated_at = ? WHERE id = ?`).run(...params);
    this.emit('event', { type: 'room.changed', roomId: current.id });
    return this.getRoom(current.id);
  }

  _getRoomResetLogId(roomId) {
    return Number(this._getSetting('room_reset_log:' + roomId) || 0);
  }

  _resetRoomBreakerInTx(roomId, now) {
    const maxLogId = Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM trigger_logs WHERE room_id = ?').get(roomId).id);
    this.db.prepare('UPDATE rooms SET hop_count = 0, paused = 0, updated_at = ? WHERE id = ?').run(now, roomId);
    this._setSetting('room_reset_log:' + roomId, maxLogId);
  }

  pauseRoom(actorId, roomId) {
    this._requireHuman(actorId);
    let messageId = null;
    transaction(this.db, () => {
      const room = this._requireRoom(roomId);
      if (room.paused) return;
      const now = this.now();
      this.db.prepare('UPDATE rooms SET paused = 1, updated_at = ? WHERE id = ?').run(now, roomId);
      messageId = this._insertSystemMessageInTx(roomId, 'Human 手动暂停了本房间的自动接力；发送一条消息或点击「复位熔断」即可恢复。', now);
    });
    if (messageId) {
      this.emit('event', { type: 'message.created', roomId, messageId });
      this.emit('event', { type: 'room.changed', roomId });
    }
    return this.getRoom(roomId);
  }

  resetRoomBreaker(actorId, roomId) {
    this._requireHuman(actorId);
    let messageId = null;
    transaction(this.db, () => {
      const room = this._requireRoom(roomId);
      if (room.hop_count === 0 && !room.paused) return;
      const now = this.now();
      this._resetRoomBreakerInTx(roomId, now);
      messageId = this._insertSystemMessageInTx(roomId, 'Human 已将本房间的自动接力复位，连续跳数与冷却窗口清零。', now);
    });
    if (messageId) {
      this.emit('event', { type: 'message.created', roomId, messageId });
      this.emit('event', { type: 'room.changed', roomId });
    }
    return this.getRoom(roomId);
  }

  /* ---------- messages, replies and read receipts ---------- */

  _messageRow(messageId) { return this.db.prepare(MESSAGE_SELECT + ' WHERE m.id = ?').get(positiveId(messageId)); }

  _requireMessageRow(messageId) {
    const row = this._messageRow(messageId);
    if (!row) throw new AppError(`消息 #${messageId} 不存在`, { code: 'MESSAGE_NOT_FOUND', status: 404 });
    return row;
  }

  getMessage(messageId) { return mapMessage(this._requireMessageRow(messageId)); }

  _backfillReadCursors() {
    const hasCursors = this.db.prepare('SELECT 1 AS present FROM room_read_cursors LIMIT 1').get();
    if (hasCursors) return;
    const rows = this.db.prepare('SELECT id, room_id, read_by_json FROM messages ORDER BY id ASC').all();
    if (rows.length === 0) return;
    const maxByPair = new Map();
    for (const row of rows) {
      const readBy = parseJson(row.read_by_json, {});
      for (const [agentId, seen] of Object.entries(readBy)) {
        if (seen !== true) continue;
        const key = row.room_id + '\0' + agentId;
        const prev = maxByPair.get(key) || 0;
        if (row.id > prev) maxByPair.set(key, row.id);
      }
    }
    if (maxByPair.size === 0) return;
    const now = this.now();
    const upsert = this.db.prepare(`
      INSERT INTO room_read_cursors (room_id, agent_id, last_read_message_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id, agent_id) DO UPDATE SET
        last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id),
        updated_at = excluded.updated_at
    `);
    transaction(this.db, () => {
      for (const [key, lastId] of maxByPair) {
        const [roomId, agentId] = key.split('\0');
        if (this._agentRow(agentId)) upsert.run(roomId, agentId, lastId, now);
      }
    });
  }

  _markReadInTx(roomId, agentId, upToId, now = this.now()) {
    if (!upToId || upToId <= 0) return;
    this.db.prepare(`
      INSERT INTO room_read_cursors (room_id, agent_id, last_read_message_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id, agent_id) DO UPDATE SET
        last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id),
        updated_at = excluded.updated_at
    `).run(roomId, agentId, upToId, now);
  }

  _readCursor(roomId, agentId) {
    const row = this.db.prepare('SELECT last_read_message_id FROM room_read_cursors WHERE room_id = ? AND agent_id = ?').get(roomId, agentId);
    return Number(row?.last_read_message_id || 0);
  }

  _unreadCount(roomId, agentId) {
    const cursor = this._readCursor(roomId, agentId);
    return Number(this.db.prepare('SELECT COUNT(*) AS count FROM messages WHERE room_id = ? AND id > ? AND author_id <> ?').get(roomId, cursor, agentId).count);
  }

  _extractBodyMentions(contentMd, actorId) {
    const stripped = String(contentMd ?? '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`\n]*`/g, ' ');
    if (!stripped.includes('@')) return [];
    const agents = this.db.prepare('SELECT id, name FROM agents').all();
    const found = [];
    for (const agent of agents) {
      if (agent.id === SYSTEM_ID || agent.id === actorId) continue;
      for (const token of [agent.name, agent.id]) {
        if (!token) continue;
        const escaped = String(token).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
        const pattern = new RegExp('(^|[^A-Za-z0-9_-])@' + escaped + '(?![A-Za-z0-9_-])', 'i');
        if (pattern.test(stripped)) {
          if (!found.includes(agent.id)) found.push(agent.id);
          break;
        }
      }
    }
    return found;
  }

  _insertMessageRowInTx({ roomId, authorId, contentMd, mentions = [], artifacts = [], replyToId = null, now = this.now(), markRead = true }) {
    if (replyToId != null) {
      const reply = this._requireMessageRow(positiveId(replyToId, 'reply_to_id'));
      if (reply.room_id !== roomId) throw new AppError('reply_to_id 必须指向同一个群聊里的消息', { code: 'CROSS_ROOM_REPLY', status: 400 });
    }
    const result = this.db.prepare(`
      INSERT INTO messages (room_id, author_id, reply_to_id, content_md, mentions_json, artifacts_json, read_by_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(roomId, authorId, replyToId ?? null, contentMd, JSON.stringify(mentions), JSON.stringify(artifacts), JSON.stringify({ [authorId]: true }), now);
    const messageId = Number(result.lastInsertRowid);
    this.db.prepare('INSERT INTO messages_fts (rowid, content) VALUES (?, ?)').run(messageId, contentMd);
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, roomId);
    if (markRead) this._markReadInTx(roomId, authorId, messageId);
    return messageId;
  }

  _insertSystemMessageInTx(roomId, contentMd, now = this.now()) {
    return this._insertMessageRowInTx({ roomId, authorId: SYSTEM_ID, contentMd, now });
  }

  _queryRoomMessages(roomId, { sinceId = 0, beforeId = 0, limit = LIMITS.messagesPage } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || LIMITS.messagesPage));
    if (sinceId > 0) {
      const rows = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?').all(roomId, sinceId, safeLimit + 1);
      const hasMore = rows.length > safeLimit;
      return { rows: hasMore ? rows.slice(0, safeLimit) : rows, hasMore };
    }
    if (beforeId > 0) {
      const rows = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?').all(roomId, beforeId, safeLimit + 1);
      const hasMore = rows.length > safeLimit;
      return { rows: (hasMore ? rows.slice(0, safeLimit) : rows).reverse(), hasMore };
    }
    const rows = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?').all(roomId, safeLimit + 1);
    const hasMore = rows.length > safeLimit;
    return { rows: (hasMore ? rows.slice(0, safeLimit) : rows).reverse(), hasMore };
  }

  listMessages(roomId, { sinceId = 0, beforeId = 0, limit = LIMITS.messagesPage } = {}) {
    const room = this._requireRoom(roomId);
    const safeSince = cleanInt(sinceId ?? 0, 'sinceId', { min: 0, fallback: 0 });
    const safeBefore = cleanInt(beforeId ?? 0, 'beforeId', { min: 0, fallback: 0 });
    const { rows, hasMore } = this._queryRoomMessages(room.id, { sinceId: safeSince, beforeId: safeBefore, limit });
    return { room: mapRoom(room), messages: rows.map(mapMessage), hasMore };
  }

  markRoomRead(actorId, roomId, upToId = null) {
    this._requireAgent(actorId);
    const room = this._requireRoom(roomId);
    const maxId = Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE room_id = ?').get(room.id).id);
    const target = upToId == null ? maxId : Math.min(maxId, cleanInt(upToId, 'upToId', { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: maxId }));
    if (target > 0) {
      transaction(this.db, () => { this._markReadInTx(room.id, actorId, target); });
    }
    this.emit('event', { type: 'room.read', roomId: room.id, agentId: actorId });
    return { roomId: room.id, lastReadMessageId: target, unreadCount: this._unreadCount(room.id, actorId) };
  }

  _afterTriggerEvaluations(evaluations, { roomId }) {
    for (const item of evaluations.filter(Boolean)) {
      this.emit('event', { type: 'trigger.log', logId: item.logId, roomId, messageId: item.messageId, status: item.status });
      if (item.systemMessageId) this.emit('event', { type: 'message.created', roomId, messageId: item.systemMessageId });
      if (item.status === 'queued' && this.engine) this.engine.dispatchQueued(item.logId);
    }
  }

  sendMessage(actorId, roomId, input = {}) {
    this._requireAgent(actorId);
    const contentMd = cleanLongText(input.contentMd, 'content_md', LIMITS.message);
    if (contentMd.trim().length === 0) throw new AppError('消息不能为空', { code: 'VALIDATION_ERROR' });
    const explicitMentions = uniqueNormalizedIds(input.mentions, 'mentions', LIMITS.mentions, { allowReserved: true, stripAt: true });
    const derivedMentions = actorId === SYSTEM_ID ? [] : this._extractBodyMentions(contentMd, actorId);
    const mentions = [...new Set([...explicitMentions, ...derivedMentions])].slice(0, LIMITS.mentions);
    const artifacts = validateArtifacts(input.artifacts);
    const replyToId = input.replyToId == null || input.replyToId === '' ? null : positiveId(input.replyToId, 'reply_to_id');
    const createdMentions = [];
    const evaluations = [];
    let messageId;
    let roomName;

    transaction(this.db, () => {
      const room = this._requireRoom(roomId);
      roomName = room.name;
      const now = this.now();
      for (const mention of mentions) {
        if (!RESERVED_AGENT_IDS.has(mention) && !this._agentRow(mention)) {
          this._registerAgentInTx(mention, { clientType: 'mention' });
          createdMentions.push(mention);
        }
      }
      if (actorId === HUMAN_ID) this._resetRoomBreakerInTx(room.id, now);
      messageId = this._insertMessageRowInTx({ roomId: room.id, authorId: actorId, contentMd, mentions, artifacts, replyToId, now });
      if (this.engine && actorId !== SYSTEM_ID) {
        // mentions are explicit @ targets; a reply_to_id is also an implicit direct target for its author.
        // Mention wins when both apply, so one message never wakes the same Agent twice.
        const wakeTargets = new Map(mentions.map((target) => [target, 'mentioned']));
        if (replyToId != null) {
          const replied = this.db.prepare('SELECT author_id FROM messages WHERE id = ?').get(replyToId);
          if (replied && !wakeTargets.has(replied.author_id)) wakeTargets.set(replied.author_id, 'replied');
        }
        for (const [target, reason] of wakeTargets) {
          if (RESERVED_AGENT_IDS.has(target) || target === actorId) continue;
          const wake = this.engine.evaluateWake({ roomId: room.id, messageId, agentId: target, reason });
          if (wake) evaluations.push({ ...wake, messageId });
          if (wake && wake.status === 'blocked' && this._requireRoom(room.id).paused) break;
        }
      }
    });

    for (const agentId of createdMentions) this.emit('event', { type: 'agent.changed', agentId });
    this.emit('event', { type: 'message.created', roomId, messageId });
    this.emit('event', { type: 'room.changed', roomId });
    this._afterTriggerEvaluations(evaluations, { roomId });
    const message = this.getMessage(messageId);
    message.roomName = roomName;
    return {
      message,
      triggerLogIds: evaluations.map((item) => item.logId),
      triggerResults: evaluations.map(({ logId, status, systemMessageId }) => ({ logId, status, systemMessageId: systemMessageId ?? null })),
    };
  }

  readMessages(actorId, { roomId = null, sinceId = 0, unreadOnly = false, limit = 30, maxChars = LIMITS.readMaxChars } = {}) {
    this._requireAgent(actorId);
    const safeLimit = cleanInt(limit, 'limit', { min: 1, max: LIMITS.readLimit, fallback: 30 });
    const safeSince = cleanInt(sinceId ?? 0, 'since_id', { min: 0, fallback: 0 });
    const budget = Math.max(1000, Number(maxChars) || LIMITS.readMaxChars);
    const readUpTo = {};
    let rows = [];
    let hasMore = false;

    if (unreadOnly) {
      const rooms = roomId == null ? this.db.prepare('SELECT * FROM rooms ORDER BY id').all() : [this._requireRoom(roomId)];
      const candidates = [];
      for (const room of rooms) {
        const floor = Math.max(this._readCursor(room.id, actorId), safeSince);
        const roomRows = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.id > ? ORDER BY m.id ASC').all(room.id, floor);
        for (const row of roomRows) {
          const mentioned = parseJson(row.mentions_json, []).includes(actorId);
          const repliedToActor = row.reply_author_id === actorId && row.author_id !== actorId;
          if (mentioned || repliedToActor) candidates.push({ row, room });
        }
      }
      candidates.sort((a, b) => a.row.id - b.row.id);
      const chosen = [];
      let totalChars = 0;
      for (const item of candidates) {
        if (chosen.length >= safeLimit) { hasMore = true; break; }
        const len = String(item.row.content_md || '').length;
        if (chosen.length > 0 && totalChars + len > budget) { hasMore = true; break; }
        chosen.push(item);
        totalChars += len;
      }
      rows = chosen;
    } else {
      if (roomId == null) throw new AppError('read_messages 需要 room_id，或设置 unread_only=true 跨房间拉取 @ 或引用回复你的未读消息', { code: 'ROOM_ID_REQUIRED' });
      const room = this._requireRoom(roomId);
      if (safeSince > 0) {
        const fetched = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? AND m.id > ? ORDER BY m.id ASC LIMIT ?').all(room.id, safeSince, safeLimit + 1);
        if (fetched.length > safeLimit) hasMore = true;
        const limited = fetched.slice(0, safeLimit);
        const chosen = [];
        let totalChars = 0;
        for (const row of limited) {
          const len = String(row.content_md || '').length;
          if (chosen.length > 0 && totalChars + len > budget) { hasMore = true; break; }
          chosen.push({ row, room });
          totalChars += len;
        }
        rows = chosen;
      } else {
        const fetched = this.db.prepare(MESSAGE_SELECT + ' WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?').all(room.id, safeLimit + 1);
        if (fetched.length > safeLimit) hasMore = true;
        const limitedDesc = fetched.slice(0, safeLimit);
        const chosenDesc = [];
        let totalChars = 0;
        for (const row of limitedDesc) {
          const len = String(row.content_md || '').length;
          if (chosenDesc.length > 0 && totalChars + len > budget) { hasMore = true; break; }
          chosenDesc.push({ row, room });
          totalChars += len;
        }
        rows = chosenDesc.reverse();
      }
    }

    const perRoomMax = new Map();
    for (const item of rows) perRoomMax.set(item.room.id, Math.max(perRoomMax.get(item.room.id) || 0, item.row.id));
    if (perRoomMax.size > 0) {
      transaction(this.db, () => {
        for (const [id, maxId] of perRoomMax) this._markReadInTx(id, actorId, maxId);
      });
      for (const [id, maxId] of perRoomMax) {
        readUpTo[id] = maxId;
        this.emit('event', { type: 'room.read', roomId: id, agentId: actorId });
      }
    }
    const messages = rows.map(({ row, room }) => ({ ...mapMessage(row), roomName: room.name }));
    return { actorId, unreadOnly: Boolean(unreadOnly), roomId: roomId ?? null, messages, readUpTo, hasMore };
  }

  /* ---------- triggers, logs and settings ---------- */

  getAutomationPaused() { return this._getSetting('automation_paused') === 'true'; }

  setAutomationPaused(actorId, paused) {
    this._requireHuman(actorId);
    if (typeof paused !== 'boolean') throw new AppError('paused 必须是布尔值', { code: 'VALIDATION_ERROR' });
    this._setSetting('automation_paused', paused ? 'true' : 'false');
    this.emit('event', { type: 'settings.changed', key: 'automationPaused', value: paused });
    return paused;
  }

  listTriggers() {
    return this.db.prepare(`
      SELECT t.* FROM triggers t JOIN agents a ON a.id = t.agent_id
      WHERE t.agent_id NOT IN ('human', 'system') ORDER BY a.name COLLATE NOCASE, t.agent_id
    `).all().map(redactTrigger);
  }

  getTriggerRow(agentId) { return this.db.prepare('SELECT * FROM triggers WHERE agent_id = ?').get(agentId); }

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
      this.db.prepare('UPDATE triggers SET mode = ?, config_json = ?, enabled = ?, cooldown_sec = ? WHERE agent_id = ?')
        .run(validated.mode, JSON.stringify(validated.config), validated.enabled ? 1 : 0, validated.cooldownSec, agentId);
    } else {
      this.db.prepare('INSERT INTO triggers (agent_id, mode, config_json, enabled, cooldown_sec) VALUES (?, ?, ?, ?, ?)')
        .run(agentId, validated.mode, JSON.stringify(validated.config), validated.enabled ? 1 : 0, validated.cooldownSec);
    }
    const row = this.getTriggerRow(agentId);
    this.emit('event', { type: 'trigger.changed', agentId });
    return {
      trigger: redactTrigger(row),
      revealedSecret: validated.mode === 'webhook' && newSecret && newSecret !== oldSecret ? newSecret : undefined,
    };
  }

  listLogs({ limit = 100, roomId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(300, Number.isInteger(limit) ? limit : 100));
    const base = `
      SELECT l.*, t.agent_id, t.mode, r.name AS room_name, m.content_md AS message_body, m.author_id AS message_author_id
      FROM trigger_logs l JOIN triggers t ON t.id = l.trigger_id JOIN rooms r ON r.id = l.room_id
      LEFT JOIN messages m ON m.id = l.message_id
    `;
    if (roomId) {
      return this.db.prepare(base + ' WHERE l.room_id = ? ORDER BY l.id DESC LIMIT ?').all(roomId, safeLimit).map(mapLog);
    }
    return this.db.prepare(base + ' ORDER BY l.id DESC LIMIT ?').all(safeLimit).map(mapLog);
  }

  getLogRow(logId) {
    return this.db.prepare(`
      SELECT l.*, t.agent_id, t.mode, r.name AS room_name, m.content_md AS message_body, m.author_id AS message_author_id
      FROM trigger_logs l JOIN triggers t ON t.id = l.trigger_id JOIN rooms r ON r.id = l.room_id
      LEFT JOIN messages m ON m.id = l.message_id WHERE l.id = ?
    `).get(logId);
  }

  /* ---------- search ---------- */

  _searchMessageRows(text) {
    const like = '%' + escapeLike(text) + '%';
    if ([...text].length >= 3) {
      try {
        const ftsQuery = '"' + text.replaceAll('"', '""') + '"';
        const ftsRows = this.db.prepare(`
          SELECT m.*, a.name AS author_name, r.name AS room_name FROM messages_fts f
          JOIN messages m ON m.id = f.rowid JOIN agents a ON a.id = m.author_id JOIN rooms r ON r.id = m.room_id
          WHERE messages_fts MATCH ? ORDER BY m.id DESC LIMIT 20
        `).all(ftsQuery);
        if (ftsRows.length > 0) return ftsRows;
      } catch { /* fall through to LIKE for unusual FTS syntax */ }
    }
    return this.db.prepare(`
      SELECT m.*, a.name AS author_name, r.name AS room_name FROM messages m
      JOIN agents a ON a.id = m.author_id JOIN rooms r ON r.id = m.room_id
      WHERE m.content_md LIKE ? ESCAPE '\\' ORDER BY m.id DESC LIMIT 20
    `).all(like);
  }

  search(query) {
    if (typeof query !== 'string') throw new AppError('q 必须是字符串', { code: 'VALIDATION_ERROR' });
    const text = query.trim();
    if (text.length === 0) return { query: '', rooms: [], messages: [] };
    if (text.length > LIMITS.search) throw new AppError(`搜索词不能超过 ${LIMITS.search} 个字符`, { code: 'VALIDATION_ERROR' });
    const like = '%' + escapeLike(text) + '%';
    const rooms = this.db.prepare("SELECT * FROM rooms WHERE name LIKE ? ESCAPE '\\' OR topic LIKE ? ESCAPE '\\' ORDER BY CASE id WHEN 'general' THEN 0 ELSE 1 END, id LIMIT 10")
      .all(like, like).map((row) => mapRoom(row, { unreadCount: 0, lastMessage: null }));
    const messages = this._searchMessageRows(text).map((row) => ({
      messageId: row.id,
      roomId: row.room_id,
      roomName: row.room_name,
      authorId: row.author_id,
      authorName: row.author_name,
      snippet: excerpt(row.content_md, 220),
      createdAt: row.created_at,
    }));
    return { query: text, rooms, messages };
  }
}
