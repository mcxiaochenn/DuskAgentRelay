import { createMcpHandler, McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';

import { APP_VERSION, HUMAN_ID, LIMITS, PRIORITIES } from '../constants.js';
import { AppError, normalizeAgentId } from '../util.js';

const AGENT_HEADER_HINT = '缺少调用方身份。请在 HTTP 请求头传 X-Agent-Id（stdio shim 用 --agent <id>），或使用 ?agent=<id> 查询参数。';

function errorPayload(error) {
  if (error instanceof AppError) {
    return { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
  }
  return { error: { code: 'INTERNAL_ERROR', message: error?.message || String(error) } };
}

function toolOk(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function toolFail(error) {
  const payload = errorPayload(error);
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function asHandler(fn) {
  return async (args) => {
    try {
      return toolOk(await fn(args));
    } catch (error) {
      return toolFail(error);
    }
  };
}

function identityFromRequest(request) {
  if (!request) return {};
  const url = new URL(request.url);
  return {
    headerId: request.headers.get('x-agent-id') ?? undefined,
    queryId: url.searchParams.get('agent') ?? undefined,
    clientType: request.headers.get('x-agent-client') ?? 'mcp-http',
  };
}

function resolveActor(hub, request, fallbackAgentId) {
  const identity = identityFromRequest(request);
  const raw = identity.headerId ?? identity.queryId ?? fallbackAgentId;
  if (raw == null || String(raw).trim() === '') throw new AppError(AGENT_HEADER_HINT, { code: 'AGENT_ID_REQUIRED', status: 400 });
  const clientType = String(identity.clientType || 'mcp-http').trim().slice(0, 40) || 'mcp-http';
  return hub.registerAgent(raw, { clientType }).agent;
}

function boardSummary(hub) {
  const boards = hub.listBoards();
  const cards = hub.listCards();
  const agents = hub.listAgents();
  return {
    generatedAt: hub.now(),
    automationPaused: hub.getAutomationPaused(),
    boards: boards.map((board) => ({
      ...board,
      cardCounts: Object.fromEntries(board.columns.map((column) => [
        column.id, cards.filter((card) => card.boardId === board.id && card.columnId === column.id).length,
      ])),
      openCards: cards.filter((card) => card.boardId === board.id && card.columnId !== 'done').map((card) => ({
        id: card.id, title: card.title, columnId: card.columnId, assigneeId: card.assigneeId,
        priority: card.priority, hopCount: card.hopCount, commentCount: card.commentCount, updatedAt: card.updatedAt,
      })),
    })),
    agents: agents.map((agent) => ({
      id: agent.id, name: agent.name, role: agent.role, clientType: agent.clientType, lastSeenAt: agent.lastSeenAt,
    })),
  };
}

const CARD_SUMMARY_NOTE = 'compact card list; use get_card(card_id) for complete Markdown and comments';

/** Builds a fresh MCP server for one stateless HTTP exchange. */
export function buildMcpServer(hub, request) {
  const server = new McpServer(
    { name: 'DuskAgentRelay', version: APP_VERSION },
    { instructions: 'DuskAgentRelay is a local shared kanban for handing work between agents. Call board_inbox first, then get_card for full context. After work, leave add_comment and update_card so the next agent can continue.' },
  );

  server.registerTool(
    'board_inbox',
    {
      title: 'Read my relay inbox',
      description: 'High-frequency entry point. Returns compact cards assigned to the current agent plus unread @mention summaries, without full comment bodies. Identity comes from X-Agent-Id / ?agent= or the optional fallback parameter.',
      inputSchema: z.object({
        agent_id: z.string().optional().describe('Fallback identity only when the transport carries no X-Agent-Id or ?agent='),
        board_id: z.number().int().positive().optional().describe('Limit the inbox to one board'),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request, args.agent_id);
      const inbox = hub.getInbox(actor.id, { boardId: args.board_id });
      return { ...inbox, note: CARD_SUMMARY_NOTE };
    }),
  );

  server.registerTool(
    'get_card',
    {
      title: 'Read a card and mark it read',
      description: 'Returns one card with its full Markdown description, comment timeline and artifact paths. Advances the current agent read marker to the largest returned comment id.',
      inputSchema: z.object({
        card_id: z.number().int().positive(),
        since_comment_id: z.number().int().min(0).optional().describe('Only return comments newer than this id; card metadata is still returned'),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const detail = hub.getCard(args.card_id, { actorId: actor.id, sinceCommentId: args.since_comment_id ?? 0, markRead: true });
      return {
        card: detail.card,
        board: { id: detail.board.id, name: detail.board.name, workspacePath: detail.board.workspacePath, columns: detail.board.columns },
        comments: detail.comments.map(({ readBy, ...comment }) => comment),
        readUpTo: detail.comments.length ? detail.comments[detail.comments.length - 1].id : 0,
      };
    }),
  );

  server.registerTool(
    'create_card',
    {
      title: 'Create a relay card',
      description: 'Create a new card in the first board (or the supplied board_id if you want to extend it). The card defaults to backlog. Creation does not wake the assignee; only a real transfer or mention does.',
      inputSchema: z.object({
        title: z.string().min(1).max(LIMITS.title),
        description_md: z.string().max(LIMITS.description),
        column_id: z.string().optional(),
        assignee_id: z.string().optional(),
        priority: z.enum(PRIORITIES).optional(),
        board_id: z.number().int().positive().optional().describe('Optional board selector; defaults to the first board'),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const detail = hub.createCard(actor.id, {
        boardId: args.board_id,
        title: args.title,
        descriptionMd: args.description_md,
        columnId: args.column_id,
        assigneeId: args.assignee_id,
        priority: args.priority,
      });
      return { card: detail.card, boardId: detail.board.id, columnId: detail.card.columnId };
    }),
  );

  server.registerTool(
    'add_comment',
    {
      title: 'Add a card comment',
      description: 'Append a structured Markdown comment with optional agent mentions and local artifact paths. Mentioning another agent evaluates that agent trigger; Human actions reset hop_count and cooldown.',
      inputSchema: z.object({
        card_id: z.number().int().positive(),
        content_md: z.string().min(1).max(LIMITS.comment),
        mentions: z.array(z.string()).max(LIMITS.mentions).optional(),
        artifacts: z.array(z.string()).max(LIMITS.artifacts).optional(),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const result = hub.addComment(actor.id, args.card_id, {
        contentMd: args.content_md, mentions: args.mentions, artifacts: args.artifacts,
      });
      return {
        comment: {
          id: result.comment.id, cardId: result.comment.cardId, authorId: result.comment.authorId,
          contentMd: result.comment.contentMd, mentions: result.comment.mentions,
          artifacts: result.comment.artifacts, createdAt: result.comment.createdAt,
        },
        triggerLogIds: result.triggerLogIds,
        triggerResults: result.triggerResults,
      };
    }),
  );

  server.registerTool(
    'update_card',
    {
      title: 'Move, assign or reprioritize a card',
      description: 'Update the card column, assignee or priority. Agents must follow the relay transition table; humans can move freely. An actual reassignment to another agent evaluates the trigger and circuit breaker.',
      inputSchema: z.object({
        card_id: z.number().int().positive(),
        column_id: z.string().optional(),
        assignee_id: z.string().nullable().optional(),
        priority: z.enum(PRIORITIES).optional(),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const patch = {};
      if (args.column_id !== undefined) patch.columnId = args.column_id;
      if (args.assignee_id !== undefined) patch.assigneeId = args.assignee_id;
      if (args.priority !== undefined) patch.priority = args.priority;
      if (Object.keys(patch).length === 0) throw new AppError('至少提供 column_id、assignee_id 或 priority 之一', { code: 'VALIDATION_ERROR' });
      const detail = hub.updateCard(actor.id, args.card_id, patch);
      return {
        card: detail.card,
        triggerLogIds: detail.triggerLogIds,
        boardId: detail.board.id,
      };
    }),
  );

  server.registerResource(
    'board-summary',
    'relay://board/summary',
    {
      title: 'Relay board summary',
      description: 'Read-only overview of all boards, open cards, agents and automation state.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(boardSummary(hub), null, 2) }],
    }),
  );

  server.registerResource(
    'card-detail',
    new ResourceTemplate('relay://cards/{id}', { list: undefined }),
    {
      title: 'Relay card detail',
      description: 'Read-only full card, timeline and local artifact paths. Does not advance any read marker.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const id = Number(Array.isArray(variables.id) ? variables.id[0] : variables.id);
      if (!Number.isInteger(id) || id <= 0) throw new AppError('卡片 URI 的 id 必须是正整数', { code: 'INVALID_CARD_ID' });
      const detail = hub.getCard(id, { actorId: HUMAN_ID, markRead: false });
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ card: detail.card, board: detail.board, comments: detail.comments }, null, 2) }],
      };
    },
  );

  return server;
}

/**
 * Mounts the official v2 stateless MCP handler. Each HTTP request constructs a
 * fresh server, so there is no fragile session affinity. Host and Origin guards
 * are composed in front of the adapter as the SDK documentation requires.
 */
export function createMcpGateway(hub, { logger = console } = {}) {
  const handler = createMcpHandler((ctx) => buildMcpServer(hub, ctx.requestInfo), {
    logger,
    responseMode: 'json',
    legacy: 'stateless',
    maxRequestBodySize: LIMITS.jsonBodyBytes,
    onerror: (error) => logger.error?.('[mcp]', error?.message || error),
  });
  const nodeHandler = toNodeHandler(handler);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  return {
    handler: async (req, res) => {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      await nodeHandler(req, res);
    },
    close: () => handler.close(),
  };
}
