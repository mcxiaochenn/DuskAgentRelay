import assert from 'node:assert/strict';
import test from 'node:test';

import { AppError } from '../src/util.js';
import { createBoardWithAgents, createTestHub } from './helpers.js';

test('core: cards, comments, unread mentions, search and state transitions', () => {
  const ctx = createTestHub();
  const { hub } = ctx;
  const board = createBoardWithAgents(ctx, ['architect', 'builder']);
  assert.equal(hub.listAgents().find((agent) => agent.id === 'human').name, 'Human');

  const created = hub.createCard('human', {
    boardId: board.id, title: 'Ship the relay', descriptionMd: '## Goal\nMake two agents hand off cleanly.',
    assigneeId: 'builder', priority: 'high',
  });
  const cardId = created.card.id;
  assert.equal(created.card.columnId, 'backlog');
  assert.equal(created.card.hopCount, 0);

  hub.addComment('human', cardId, {
    contentMd: '请检查这条 @builder 的未读提及，以及冷却期熔断说明。', mentions: ['builder'], artifacts: ['docs/MCP.md'],
  });
  let inbox = hub.getInbox('builder');
  const inboxCard = inbox.cards.find((card) => card.id === cardId);
  assert.equal(inboxCard.unreadMentionCount, 1);
  assert.match(inboxCard.unreadMentions[0].snippet, /冷却期/);
  assert.equal('comments' in inboxCard, false, 'inbox must stay compact');

  const detail = hub.getCard(cardId, { actorId: 'builder', markRead: true });
  assert.equal(detail.comments[0].artifacts[0], 'docs/MCP.md');
  inbox = hub.getInbox('builder');
  assert.equal(inbox.cards.find((card) => card.id === cardId).unreadMentionCount, 0);

  const searchLong = hub.search('冷却期');
  assert.equal(searchLong.comments.some((hit) => hit.cardId === cardId), true, 'FTS5 trigram hit for 3+ chars');
  const searchShort = hub.search('交接');
  assert.ok(Array.isArray(searchShort.comments), 'short query falls back safely');
  const searchCards = hub.search('agents hand off');
  assert.equal(searchCards.cards.some((hit) => hit.id === cardId), true);

  assert.equal(hub.updateCard('builder', cardId, { columnId: 'in_progress' }).card.columnId, 'in_progress');
  assert.equal(hub.updateCard('builder', cardId, { columnId: 'handoff' }).card.columnId, 'handoff');
  assert.throws(() => hub.updateCard('builder', cardId, { columnId: 'backlog' }), (error) => {
    return error instanceof AppError && error.code === 'ILLEGAL_TRANSITION';
  });
  const done = hub.updateCard('builder', cardId, { columnId: 'done' }).card;
  assert.equal(done.columnId, 'done');
  assert.equal(done.hopCount, 0);
  assert.throws(() => hub.updateCard('builder', cardId, { columnId: 'in_progress' }), /只能由 Human/);

  // Human can reopen and resets automation counters.
  hub.db.prepare('UPDATE cards SET hop_count = 4 WHERE id = ?').run(cardId);
  const reopened = hub.updateCard('human', cardId, { columnId: 'backlog' }).card;
  assert.equal(reopened.columnId, 'backlog');
  assert.equal(reopened.hopCount, 0);
  assert.equal(hub.listLogs().length, 0, 'manual triggers must not write wake logs');
  ctx.db.close();
});

test('core: new agents and mentions auto-register, reserved identities are protected', () => {
  const ctx = createTestHub();
  const { hub } = ctx;
  const board = hub.createBoard('human', { name: 'Agents', workspacePath: process.cwd() });
  const card = hub.createCard('human', { boardId: board.id, title: 'Mention a newcomer', descriptionMd: '' }).card;
  const comment = hub.addComment('human', card.id, { contentMd: '@newcomer 请看这里', mentions: ['newcomer', 'human'] });
  assert.deepEqual(comment.comment.mentions, ['newcomer', 'human']);
  assert.ok(hub.listAgents().some((agent) => agent.id === 'newcomer'));
  assert.throws(() => hub.registerAgent('human'), /保留身份/);
  assert.throws(() => hub.registerAgent('system'), /保留身份/);
  assert.throws(() => hub.registerAgent('Not Valid!'), /只能包含/);
  ctx.db.close();
});

test('core: reset only applies to blocked cards and preserves comments', () => {
  const ctx = createTestHub();
  const { hub } = ctx;
  const board = hub.createBoard('human', { name: 'Reset', workspacePath: process.cwd() });
  const card = hub.createCard('human', { boardId: board.id, title: 'Blocked sample', descriptionMd: '' }).card;
  assert.throws(() => hub.resetCard('human', card.id), /只有处于待人工列/);
  hub.updateCard('human', card.id, { columnId: 'blocked' });
  hub.db.prepare('UPDATE cards SET hop_count = 5 WHERE id = ?').run(card.id);
  const reset = hub.resetCard('human', card.id);
  assert.equal(reset.card.columnId, 'backlog');
  assert.equal(reset.card.hopCount, 0);
  assert.match(reset.comments.at(-1).contentMd, /复位/);
  assert.equal(reset.comments.at(-1).authorId, 'system');
  ctx.db.close();
});
