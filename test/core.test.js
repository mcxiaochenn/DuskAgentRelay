import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/database.js';
import { seedDemo } from '../src/demo.js';
import { Hub } from '../src/core/hub.js';
import { PROJECT_ROOT } from '../src/server.js';
import { addTestAgents, createTestHub } from './helpers.js';

test('fresh hub starts with #大厅 and built-ins; demo seed is conversational and idempotent', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  let rooms = ctx.hub.listRooms();
  assert.deepEqual(rooms.map((room) => room.id), ['general']);
  assert.equal(rooms[0].name, '大厅');
  assert.equal(rooms[0].hopCount, 0);
  assert.equal(rooms[0].maxHops, 5);
  assert.equal(rooms[0].paused, false);
  assert.deepEqual(ctx.hub.listAgents().map((agent) => agent.id).sort(), ['human', 'system']);
  assert.equal(ctx.hub.listAgents().every((agent) => agent.online), true);

  assert.equal(seedDemo(ctx.hub), true);
  assert.equal(seedDemo(ctx.hub), false);
  rooms = ctx.hub.listRooms({ agentId: 'human' });
  assert.deepEqual(rooms.map((room) => room.id), ['general', 'code-review', 'architecture']);
  assert.equal(rooms[0].unreadCount, 1);
  assert.equal(rooms.find((room) => room.id === 'code-review').unreadCount, 2);
  assert.equal(rooms.find((room) => room.id === 'architecture').unreadCount, 2);
  assert.equal(rooms.find((room) => room.id === 'architecture').paused, true);
  assert.equal(rooms.find((room) => room.id === 'architecture').hopCount, 5);
  assert.match(rooms[0].lastMessage.snippet, /@Forge/);

  const lobby = ctx.hub.listMessages('general').messages;
  assert.equal(lobby.length, 6);
  assert.equal(lobby[0].authorId, 'system');
  assert.ok(lobby.some((message) => message.replyToId != null));
  assert.ok(lobby.some((message) => message.mentions.includes('atlas')));

  const review = ctx.hub.listMessages('code-review').messages;
  assert.equal(review.length, 5);
  const forgeReply = review.find((message) => message.authorId === 'forge' && message.replyToId != null);
  assert.equal(forgeReply.replyTo.authorName, 'Atlas');
  assert.deepEqual(forgeReply.artifacts, ['src/triggers/engine.js']);
  assert.ok(review.some((message) => message.mentions.includes('forge')));

  const architecture = ctx.hub.listMessages('architecture').messages;
  assert.match(architecture.at(-1).contentMd, /自动接力已熔断/);
  assert.equal(architecture.at(-1).authorId, 'system');
  assert.equal(architecture.at(-1).author.name, 'Relay');

  const atlas = ctx.hub.listAgents().find((agent) => agent.id === 'atlas');
  assert.equal(atlas.name, 'Atlas');
  assert.equal(atlas.role, '拆解与架构');
  assert.equal(atlas.online, true);
  const triggers = ctx.hub.listTriggers();
  assert.equal(triggers.length, 2);
  assert.equal(triggers.every((trigger) => trigger.mode === 'manual' && !trigger.enabled && !('maxHops' in trigger)), true);
  assert.equal(ctx.hub.listLogs().length, 0);
  assert.equal(ctx.hub.getAutomationPaused(), false);
});

test('rooms: create/update validation, duplicate names, Human-only edits, pause and reset', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['atlas']);
  const room = ctx.hub.createRoom('atlas', { name: '#Release Prep', topic: 'Ship checklist', maxHops: 3 });
  assert.equal(room.id, 'release-prep');
  assert.equal(room.name, 'Release Prep');
  assert.equal(room.maxHops, 3);
  const duplicate = ctx.hub.createRoom('atlas', { name: 'Release Prep' });
  assert.equal(duplicate.id, 'release-prep-2');
  const chinese = ctx.hub.createRoom('atlas', { name: '发布准备' });
  assert.equal(chinese.id, 'room');
  assert.equal(ctx.hub.createRoom('atlas', { name: '发布准备' }).id, 'room-2');
  assert.throws(() => ctx.hub.createRoom('atlas', { name: '  ' }), (error) => error.code === 'VALIDATION_ERROR');
  assert.throws(() => ctx.hub.createRoom('atlas', { name: 'bad', maxHops: 0 }), (error) => error.code === 'VALIDATION_ERROR');

  assert.throws(() => ctx.hub.updateRoom('atlas', room.id, { topic: 'nope' }), (error) => error.code === 'HUMAN_ONLY');
  const updated = ctx.hub.updateRoom('human', room.id, { name: '发布检查', topic: '上线前逐项核对', maxHops: 2 });
  assert.equal(updated.name, '发布检查');
  assert.equal(updated.topic, '上线前逐项核对');
  assert.equal(updated.maxHops, 2);
  assert.equal(updated.id, room.id, 'room id stays stable after rename');
  assert.throws(() => ctx.hub.updateRoom('human', room.id, { hopCount: 10 }), (error) => error.code === 'VALIDATION_ERROR');
  assert.throws(() => ctx.hub.updateRoom('human', 'missing', { topic: 'x' }), (error) => error.code === 'ROOM_NOT_FOUND');

  const before = ctx.hub.listMessages(room.id).messages.length;
  const paused = ctx.hub.pauseRoom('human', room.id);
  assert.equal(paused.paused, true);
  assert.equal(ctx.hub.listMessages(room.id).messages.length, before + 1);
  assert.equal(ctx.hub.listMessages(room.id).messages.at(-1).authorId, 'system');
  assert.match(ctx.hub.listMessages(room.id).messages.at(-1).contentMd, /已暂停|暂停了/);
  ctx.hub.pauseRoom('human', room.id);
  assert.equal(ctx.hub.listMessages(room.id).messages.length, before + 1, 'repeated pause is a no-op');
  assert.throws(() => ctx.hub.pauseRoom('atlas', room.id), (error) => error.code === 'HUMAN_ONLY');

  ctx.db.prepare('UPDATE rooms SET hop_count = 2 WHERE id = ?').run(room.id);
  const reset = ctx.hub.resetRoomBreaker('human', room.id);
  assert.equal(reset.hopCount, 0);
  assert.equal(reset.paused, false);
  assert.match(ctx.hub.listMessages(room.id).messages.at(-1).contentMd, /复位/);
  const afterResetCount = ctx.hub.listMessages(room.id).messages.length;
  ctx.hub.resetRoomBreaker('human', room.id);
  assert.equal(ctx.hub.listMessages(room.id).messages.length, afterResetCount, 'clean room reset is a no-op');
  assert.throws(() => ctx.hub.resetRoomBreaker('atlas', room.id), (error) => error.code === 'HUMAN_ONLY');
});

test('messages: replies, artifacts, mention unread, read cursors, since_id, search and validation', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['atlas', 'forge']);
  const general = 'general';

  const first = ctx.hub.sendMessage('human', general, {
    contentMd: 'Hello @Atlas, please check **this** matrix.', mentions: ['atlas'], artifacts: ['docs/MCP.md'],
  }).message;
  assert.equal(first.author.name, 'Human');
  assert.equal(first.author.role, '本地操作者');
  assert.deepEqual(first.mentions, ['atlas']);
  assert.deepEqual(first.artifacts, ['docs/MCP.md']);
  assert.equal(first.replyTo, null);
  assert.equal(ctx.hub.listRooms({ agentId: 'atlas' }).find((room) => room.id === general).unreadCount, 1);

  const second = ctx.hub.sendMessage('atlas', general, { contentMd: 'Checking now.', replyToId: first.id, mentions: ['human'] }).message;
  assert.equal(second.replyToId, first.id);
  assert.equal(second.replyTo.authorName, 'Human');
  assert.match(second.replyTo.snippet, /Hello @Atlas/);
  assert.equal(second.author.name, 'Atlas');

  const third = ctx.hub.sendMessage('atlas', general, { contentMd: 'Another internal finding.' }).message;
  const fourth = ctx.hub.sendMessage('human', general, { contentMd: 'Two notes follow after the review.' }).message;
  let atlasRoom = ctx.hub.listRooms({ agentId: 'atlas' }).find((room) => room.id === general);
  assert.equal(atlasRoom.unreadCount, 1, 'only the last Human message is after Atlas’ read cursor');
  assert.equal(ctx.hub.readMessages('atlas', { unreadOnly: true }).messages.length, 0);
  atlasRoom = ctx.hub.listRooms({ agentId: 'atlas' }).find((room) => room.id === general);
  assert.equal(atlasRoom.unreadCount, 1, 'unread_only does not advance over non-mention messages');
  const listed = ctx.hub.listMessages(general, { limit: 2 }).messages;
  assert.deepEqual(listed.map((message) => message.id), [third.id, fourth.id]);
  assert.equal(ctx.hub.listRooms({ agentId: 'atlas' }).find((room) => room.id === general).unreadCount, 1, 'listMessages never marks read');
  const marked = ctx.hub.markRoomRead('atlas', general);
  assert.equal(marked.unreadCount, 0);
  assert.equal(marked.lastReadMessageId, fourth.id);

  const fifth = ctx.hub.sendMessage('human', general, {
    contentMd: '@Forge please verify docs/MCP.md and see the matrix.', mentions: ['forge'], replyToId: first.id, artifacts: ['docs/MCP.md'],
  }).message;
  const unread = ctx.hub.readMessages('forge', { unreadOnly: true, limit: 30 });
  assert.equal(unread.unreadOnly, true);
  assert.deepEqual(unread.messages.map((message) => message.id), [fifth.id]);
  assert.equal(unread.messages[0].roomName, '大厅');
  assert.equal(unread.messages[0].replyTo.id, first.id);
  assert.deepEqual(unread.readUpTo, { [general]: fifth.id });
  assert.equal(ctx.hub.readMessages('forge', { unreadOnly: true }).messages.length, 0);
  assert.equal(ctx.hub.readMessages('forge', { roomId: general, sinceId: fifth.id }).messages.length, 0);
  assert.equal(ctx.hub.listRooms({ agentId: 'forge' }).find((room) => room.id === general).unreadCount, 0);

  // Mentions notify only the specifically mentioned identity; reserved mentions are accepted and never create fake agents.
  const humanMention = ctx.hub.sendMessage('forge', general, { contentMd: '@Human I left a note.', mentions: ['human'] }).message;
  assert.deepEqual(ctx.hub.readMessages('human', { unreadOnly: true }).messages.map((message) => message.id), [humanMention.id]);
  const ghost = ctx.hub.sendMessage('human', general, { contentMd: '@ghost take a look', mentions: ['ghost'] }).message;
  assert.equal(ctx.hub.listAgents().find((agent) => agent.id === 'ghost').clientType, 'mention');
  assert.equal(ctx.hub.listRooms({ agentId: 'ghost' }).find((room) => room.id === general).unreadCount, ctx.hub.listMessages(general).messages.length);
  assert.equal(ctx.hub.readMessages('ghost', { unreadOnly: true }).messages.length, 1, 'new mention-only identity only has one @-mention to catch up on');
  ctx.hub.sendMessage('human', general, { contentMd: '@Relay note to system', mentions: ['system'] });
  assert.equal(ctx.hub.listAgents().some((agent) => agent.id === 'relay'), false);

  const other = ctx.hub.createRoom('human', { name: 'Other' });
  const otherMessage = ctx.hub.sendMessage('human', other.id, { contentMd: 'Elsewhere entirely' }).message;
  assert.throws(() => ctx.hub.sendMessage('atlas', general, { contentMd: 'bad reply', replyToId: otherMessage.id }), (error) => error.code === 'CROSS_ROOM_REPLY');
  assert.throws(() => ctx.hub.sendMessage('atlas', general, { contentMd: '   ' }), (error) => error.code === 'VALIDATION_ERROR');
  assert.throws(() => ctx.hub.sendMessage('atlas', general, { contentMd: 'x', replyToId: 99999 }), (error) => error.code === 'MESSAGE_NOT_FOUND');
  assert.throws(() => ctx.hub.readMessages('atlas', {}), (error) => error.code === 'ROOM_ID_REQUIRED');
  assert.throws(() => ctx.hub.readMessages('atlas', { roomId: 'missing' }), (error) => error.code === 'ROOM_NOT_FOUND');

  const long = ctx.hub.sendMessage('human', other.id, { contentMd: '验收 关键词 在短搜索里也要能找到。' }).message;
  const found = ctx.hub.search('验收');
  assert.equal(found.messages.some((hit) => hit.messageId === long.id), true);
  assert.equal(found.messages[0].roomName, 'Other');
  assert.equal(ctx.hub.search('矩阵').messages.length, 0);
  assert.equal(ctx.hub.search('matrix').messages.some((hit) => hit.messageId === fifth.id), true);
  assert.equal(ctx.hub.search('Other').rooms.some((room) => room.id === other.id), true);
  assert.deepEqual(ctx.hub.search('  '), { query: '', rooms: [], messages: [] });
});

test('auto-extracts prose @mentions, strips leading @, preserves unread_only order with hasMore, and reserves relay', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['atlas', 'forge']);

  assert.throws(() => ctx.hub.registerAgent('relay'), (error) => error.code === 'RESERVED_AGENT_ID');

  // Prose @Forge without explicit mentions array is auto-detected, while `@Atlas` inside code is ignored
  const m1 = ctx.hub.sendMessage('atlas', 'general', { contentMd: '@Forge first ping, ignore `@Forge` in code' }).message;
  assert.deepEqual(m1.mentions, ['forge']);
  // Leading @ in explicit mentions is stripped cleanly
  const m2 = ctx.hub.sendMessage('atlas', 'general', { contentMd: 'second ping', mentions: ['@Forge'] }).message;
  assert.deepEqual(m2.mentions, ['forge']);
  const m3 = ctx.hub.sendMessage('atlas', 'general', { contentMd: '@Forge third ping' }).message;

  // Reading unread_only with limit=2 returns earliest 2 in ASC order and keeps m3 unread
  const batch1 = ctx.hub.readMessages('forge', { unreadOnly: true, limit: 2 });
  assert.deepEqual(batch1.messages.map((m) => m.id), [m1.id, m2.id]);
  assert.equal(batch1.hasMore, true);
  assert.deepEqual(batch1.readUpTo, { general: m2.id });

  const batch2 = ctx.hub.readMessages('forge', { unreadOnly: true, limit: 2 });
  assert.deepEqual(batch2.messages.map((m) => m.id), [m3.id]);
  assert.equal(batch2.hasMore, false);
  assert.deepEqual(batch2.readUpTo, { general: m3.id });
});

test('unread_only includes replies to my messages without treating them as explicit mentions', (t) => {
  const ctx = createTestHub();
  t.after(() => ctx.db.close());
  addTestAgents(ctx, ['atlas', 'forge']);
  const root = ctx.hub.sendMessage('atlas', 'general', { contentMd: '请 Forge 看一下这份改动。' }).message;
  const plain = ctx.hub.sendMessage('forge', 'general', { contentMd: '这是一条不针对任何人的普通发言。' }).message;
  const reply = ctx.hub.sendMessage('forge', 'general', { contentMd: '引用回复：我看过了，没问题。', replyToId: root.id }).message;
  assert.deepEqual(reply.mentions, []);
  assert.equal(reply.replyTo.authorId, 'atlas');

  const inbox = ctx.hub.readMessages('atlas', { unreadOnly: true, limit: 30 });
  assert.deepEqual(inbox.messages.map((message) => message.id), [reply.id]);
  assert.equal(inbox.messages.some((message) => message.id === plain.id), false);
  assert.deepEqual(inbox.readUpTo, { general: reply.id });
  assert.equal(ctx.hub.readMessages('atlas', { unreadOnly: true }).messages.length, 0);

  const ownReply = ctx.hub.sendMessage('forge', 'general', { contentMd: '自己引用自己，不算新任务。', replyToId: reply.id }).message;
  assert.equal(ownReply.replyTo.authorId, 'forge');
  assert.equal(ctx.hub.readMessages('forge', { unreadOnly: true }).messages.length, 0, 'replies authored by oneself are never addressed to oneself');
});

test('migration v2 keeps old identities/settings, drops board tables and installs the chat schema', () => {
  const dataRoot = path.join(PROJECT_ROOT, '.data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const dir = fs.mkdtempSync(path.join(dataRoot, 'migration-'));
  const file = path.join(dir, 'legacy.db');
  const old = new DatabaseSync(file);
  try {
    old.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);');
    old.exec(MIGRATIONS[0].sql);
    old.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)').run('initial relay schema', new Date().toISOString());
    old.prepare('INSERT INTO agents (id, name, role, avatar_color, client_type, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)').run('legacy', 'Legacy', '旧身份', '#123456', 'mcp-http', new Date().toISOString());
    old.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('keep_me', 'yes');
    old.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('automation_paused', 'true');
    old.prepare('INSERT INTO boards (name, workspace_path, columns_json, created_at) VALUES (?, ?, ?, ?)').run('Old board', PROJECT_ROOT, '[]', new Date().toISOString());
    old.close();

    const db = openDatabase(file);
    const hub = new Hub(db, { rootDir: PROJECT_ROOT });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    for (const gone of ['boards', 'cards', 'comments', 'comments_fts']) assert.equal(tables.includes(gone), false, gone + ' should be gone');
    for (const present of ['rooms', 'messages', 'messages_fts', 'room_read_cursors', 'triggers', 'trigger_logs', 'agents', 'settings']) assert.equal(tables.includes(present), true, present + ' should exist');
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.deepEqual(db.prepare('PRAGMA table_info(rooms)').all().map((row) => row.name), ['id', 'name', 'topic', 'hop_count', 'max_hops', 'paused', 'created_at', 'updated_at']);
    assert.equal(db.prepare('PRAGMA table_info(messages)').all().some((row) => row.name === 'read_by_json'), true);
    assert.equal(db.prepare('SELECT name FROM agents WHERE id = ?').get('legacy').name, 'Legacy');
    assert.equal(db.prepare('SELECT value FROM settings WHERE key = ?').get('keep_me').value, 'yes');
    assert.equal(hub.getAutomationPaused(), true);
    assert.equal(hub.listTriggers().some((trigger) => trigger.agentId === 'legacy' && trigger.mode === 'manual'), true);
    assert.deepEqual(hub.listRooms().map((room) => room.id), ['general']);
    db.close();
  } finally {
    try { old.close(); } catch { /* already closed */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
