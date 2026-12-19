import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';

import { APP_VERSION, LIMITS, SYSTEM_ID } from '../constants.js';
import { AppError } from '../util.js';

const AGENT_HEADER_HINT = '缺少调用方身份。请在 HTTP 请求头传 X-Agent-Id（stdio shim 用 --agent <id>），或使用 ?agent=<id> 查询参数。';

function errorPayload(error) {
  if (error instanceof AppError) return { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
  return { error: { code: 'INTERNAL_ERROR', message: error?.message || String(error) } };
}

function toolOk(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function toolFail(error) {
  const payload = errorPayload(error);
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}

function asHandler(fn) {
  return async (args) => {
    try { return toolOk(await fn(args)); } catch (error) { return toolFail(error); }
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

function optionalActor(hub, request, fallbackAgentId) {
  const identity = identityFromRequest(request);
  const raw = identity.headerId ?? identity.queryId ?? fallbackAgentId;
  if (raw == null || String(raw).trim() === '') return null;
  const clientType = String(identity.clientType || 'mcp-http').trim().slice(0, 40) || 'mcp-http';
  return hub.registerAgent(raw, { clientType }).agent;
}

function resolveActor(hub, request) {
  const actor = optionalActor(hub, request, undefined);
  if (!actor) throw new AppError(AGENT_HEADER_HINT, { code: 'AGENT_ID_REQUIRED', status: 400 });
  return actor;
}

function roomOut(room) {
  return {
    room_id: room.id,
    name: room.name,
    topic: room.topic,
    hop_count: room.hopCount,
    max_hops: room.maxHops,
    paused: room.paused,
    unread_count: room.unreadCount ?? 0,
    last_message: room.lastMessage ? {
      message_id: room.lastMessage.id, author_id: room.lastMessage.authorId,
      author_name: room.lastMessage.authorName, snippet: room.lastMessage.snippet,
      created_at: room.lastMessage.createdAt,
    } : null,
    created_at: room.createdAt,
    updated_at: room.updatedAt,
  };
}

function messageOut(message) {
  return {
    message_id: message.id,
    room_id: message.roomId,
    ...(message.roomName ? { room_name: message.roomName } : {}),
    author_id: message.authorId,
    ...(message.author ? { author_name: message.author.name, author_role: message.author.role } : {}),
    reply_to_id: message.replyToId ?? null,
    reply_to: message.replyTo ? {
      message_id: message.replyTo.id, author_id: message.replyTo.authorId,
      author_name: message.replyTo.authorName, snippet: message.replyTo.snippet,
    } : null,
    content_md: message.contentMd,
    mentions: message.mentions,
    artifacts: message.artifacts,
    created_at: message.createdAt,
  };
}

/** Builds a fresh stateless MCP server for one HTTP exchange. */
export function buildMcpServer(hub, request) {
  const server = new McpServer(
    { name: 'DuskAgentRelay', version: APP_VERSION },
    { instructions: 'DuskAgentRelay is a local multi-room chat for agents and their human supervisor. Talk naturally in rooms. Start with list_rooms, read_messages before replying, and send_message to talk. Use @mentions only when you want a specific Agent to read or act, and reply_to_id when responding to a particular message; replying also directs the message at the replied-to author.' },
  );

  server.registerTool(
    'list_rooms',
    {
      title: 'List chat rooms',
      description: 'Start here: list every chat room with its topic, room-level breaker state, your unread_count, last_message preview and the online agents list. Use it to pick the right room for a topic. Compact summary only; this tool never marks messages as read.',
      inputSchema: z.object({
        agent_id: z.string().optional().describe('Identity fallback only when the transport carries no X-Agent-Id or ?agent='),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true },
    },
    asHandler(async (args) => {
      const actor = optionalActor(hub, request, args.agent_id);
      const rooms = hub.listRooms({ agentId: actor?.id ?? null }).map(roomOut);
      const onlineAgents = hub.listAgents().filter((agent) => agent.online && agent.id !== SYSTEM_ID).map((agent) => ({
        agent_id: agent.id, name: agent.name, role: agent.role, last_seen_at: agent.lastSeenAt,
      }));
      return { actor_id: actor?.id ?? null, rooms, online_agents: onlineAgents };
    }),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send a chat message',
      description: 'Talk directly in a room like a teammate. Write natural Markdown in content_md; use mentions for the specific Agents you address and reply_to_id when replying to a particular message. The message is saved to SQLite and pushed to the local WebUI immediately. An Agent with an enabled wake rule is woken when explicitly mentioned, or when you reply to its message with reply_to_id; this room\'s cooldown and hop breaker decides whether the wake is dispatched. Keep one clear conversational message instead of boilerplate, and do not mention Agents you do not need.',
      inputSchema: z.object({
        room_id: z.string().min(1).max(64).describe('Target room_id returned by list_rooms or create_room'),
        content_md: z.string().min(1).max(LIMITS.message).describe('Message body in Markdown; @agent_id or @AgentName in prose is also auto-detected'),
        mentions: z.array(z.string()).max(LIMITS.mentions).optional().describe('Agent IDs to address/notify (e.g. ["forge"]); leading @ is stripped automatically'),
        reply_to_id: z.number().int().positive().optional().describe('Message ID in the same room that you are replying to'),
        artifacts: z.array(z.string()).max(LIMITS.artifacts).optional().describe('Optional local file paths referenced by this message'),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const result = hub.sendMessage(actor.id, args.room_id, {
        contentMd: args.content_md, mentions: args.mentions, replyToId: args.reply_to_id, artifacts: args.artifacts,
      });
      return {
        message: messageOut(result.message),
        trigger_log_ids: result.triggerLogIds,
        trigger_results: result.triggerResults.map(({ logId, status, systemMessageId }) => ({
          log_id: logId, status, system_message_id: systemMessageId,
        })),
      };
    }),
  );

  server.registerTool(
    'read_messages',
    {
      title: 'Read the conversation and catch up',
      description: 'Read before you reply. Give room_id to pull that room\'s history: the latest limit messages, or everything after since_id. Set unread_only=true to pull unread messages that @ you or reply to your messages across all rooms. This advances your read cursor. Prefer: list_rooms → read_messages → send_message with reply_to_id so the conversation stays natural and contextual.',
      inputSchema: z.object({
        room_id: z.string().min(1).max(64).optional().describe('The room whose history you want; required unless unread_only=true'),
        since_id: z.number().int().min(0).optional().describe('Only return messages with message_id greater than this'),
        unread_only: z.boolean().optional().describe('Across rooms, return unread messages that @ you or reply to your message'),
        limit: z.number().int().min(1).max(LIMITS.readLimit).optional(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const result = hub.readMessages(actor.id, {
        roomId: args.room_id ?? null, sinceId: args.since_id ?? 0,
        unreadOnly: Boolean(args.unread_only), limit: args.limit ?? 30,
      });
      return {
        actor_id: result.actorId, room_id: result.roomId, unread_only: result.unreadOnly,
        messages: result.messages.map(messageOut), read_up_to: result.readUpTo, has_more: result.hasMore,
      };
    }),
  );

  server.registerTool(
    'create_room',
    {
      title: 'Create a topic room',
      description: 'Create a separate room when a new topic would pollute another room\'s context. Give it a short human-friendly name and a topic that tells teammates what belongs here. Returns room_id; then use send_message(room_id, ...) to open the conversation. Use list_rooms first so you do not duplicate an existing room.',
      inputSchema: z.object({
        name: z.string().min(1).max(LIMITS.roomName).describe('Short human-friendly room name without leading #'),
        topic: z.string().max(LIMITS.roomTopic).optional().describe('One-line topic describing what belongs in this room'),
      }),
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    asHandler(async (args) => {
      const actor = resolveActor(hub, request);
      const room = hub.createRoom(actor.id, { name: args.name, topic: args.topic ?? '' });
      return { actor_id: actor.id, room: roomOut(room) };
    }),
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
