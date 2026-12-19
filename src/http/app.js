import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import sea from 'node:sea';
import { WebSocketServer } from 'ws';

import { APP_NAME, APP_VERSION, HUMAN_ID, LIMITS } from '../constants.js';
import { seedDemo } from '../demo.js';
import { createMcpGateway } from '../mcp/server.js';
import { AppError } from '../util.js';
import { isAllowedHost, isAllowedOrigin, setCommonHeaders, setStaticHeaders } from './security.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = String(text);
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function apiErrorPayload(error) {
  if (error instanceof AppError) {
    return { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } };
  }
  return { error: { code: 'INTERNAL_ERROR', message: '服务内部错误' } };
}

async function readJsonBody(req, maxBytes = LIMITS.jsonBodyBytes) {
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new AppError('写请求必须使用 Content-Type: application/json', { code: 'UNSUPPORTED_MEDIA_TYPE', status: 415 });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new AppError(`请求体不能超过 ${maxBytes} 字节`, { code: 'PAYLOAD_TOO_LARGE', status: 413 });
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new Error('not an object');
    }
    return body;
  } catch {
    throw new AppError('请求体不是有效的 JSON 对象', { code: 'INVALID_JSON', status: 400 });
  }
}

export function createRelayHttpServer({ hub, rootDir, dataDir, webDir = path.join(rootDir, 'dist'), logger = console, port = 17420, host = '127.0.0.1' }) {
  let actualPort = port;
  const mcpGateway = createMcpGateway(hub, { logger });
  const shimEntryPath = path.join(rootDir, 'bin', 'relay-shim.js');
  const shimCommandPath = path.join(rootDir, 'bin', 'relay-shim.cmd');
  const webRoot = path.resolve(webDir);

  function bootstrap() {
    return {
      app: {
        name: APP_NAME,
        version: APP_VERSION,
        rootDir,
        dataDir,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        nodePath: process.execPath,
        executablePath: process.execPath,
        isPackaged: Boolean(sea?.isSea?.()),
        shimEntryPath,
        shimCommandPath,
      },
      rooms: hub.listRooms({ agentId: HUMAN_ID }),
      agents: hub.listAgents(),
      triggers: hub.listTriggers(),
      logs: hub.listLogs({ limit: 100 }),
      settings: { automationPaused: hub.getAutomationPaused() },
    };
  }

  function roomIdFromMatch(raw) {
    try { return decodeURIComponent(raw); } catch { return raw; }
  }

  async function routeApi(req, res, url) {
    const method = req.method || 'GET';
    const pathname = url.pathname;
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, name: APP_NAME, version: APP_VERSION, time: hub.now() });
    }
    if (method === 'GET' && pathname === '/api/bootstrap') {
      return sendJson(res, 200, bootstrap());
    }
    if (method === 'POST' && pathname === '/api/demo/seed') {
      await readJsonBody(req);
      return sendJson(res, 200, { seeded: seedDemo(hub) });
    }
    if (method === 'GET' && pathname === '/api/rooms') {
      return sendJson(res, 200, { rooms: hub.listRooms({ agentId: HUMAN_ID }) });
    }
    if (method === 'POST' && pathname === '/api/rooms') {
      const body = await readJsonBody(req);
      return sendJson(res, 201, { room: hub.createRoom(HUMAN_ID, body) });
    }
    const messagesMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/messages$/);
    if (messagesMatch) {
      const roomId = roomIdFromMatch(messagesMatch[1]);
      if (method === 'GET') {
        const sinceId = Number(url.searchParams.get('sinceId') ?? 0);
        const beforeId = Number(url.searchParams.get('beforeId') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? 100);
        return sendJson(res, 200, hub.listMessages(roomId, { sinceId, beforeId, limit }));
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, hub.sendMessage(HUMAN_ID, roomId, body));
      }
      throw new AppError('不支持的请求方法', { code: 'METHOD_NOT_ALLOWED', status: 405 });
    }
    const readMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/read$/);
    if (readMatch && method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hub.markRoomRead(HUMAN_ID, roomIdFromMatch(readMatch[1]), body.upToId ?? null));
    }
    const resetMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/reset-breaker$/);
    if (resetMatch && method === 'POST') {
      await readJsonBody(req);
      return sendJson(res, 200, { room: hub.resetRoomBreaker(HUMAN_ID, roomIdFromMatch(resetMatch[1])) });
    }
    const pauseMatch = pathname.match(/^\/api\/rooms\/([^/]+)\/pause$/);
    if (pauseMatch && method === 'POST') {
      await readJsonBody(req);
      return sendJson(res, 200, { room: hub.pauseRoom(HUMAN_ID, roomIdFromMatch(pauseMatch[1])) });
    }
    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch) {
      const roomId = roomIdFromMatch(roomMatch[1]);
      if (method === 'GET') return sendJson(res, 200, { room: hub.getRoom(roomId) });
      if (method === 'PATCH') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { room: hub.updateRoom(HUMAN_ID, roomId, body) });
      }
      throw new AppError('不支持的请求方法', { code: 'METHOD_NOT_ALLOWED', status: 405 });
    }
    const agentMatch = pathname.match(/^\/api\/agents\/([a-z0-9_-]+)$/);
    if (agentMatch && method === 'PATCH') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { agent: hub.updateAgent(HUMAN_ID, agentMatch[1], body) });
    }
    const triggerMatch = pathname.match(/^\/api\/triggers\/([a-z0-9_-]+)$/);
    if (triggerMatch && method === 'PUT') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hub.updateTrigger(HUMAN_ID, triggerMatch[1], body));
    }
    if (method === 'PATCH' && pathname === '/api/settings/automation') {
      const body = await readJsonBody(req);
      const paused = hub.setAutomationPaused(HUMAN_ID, body.paused);
      return sendJson(res, 200, { automationPaused: paused });
    }
    if (method === 'GET' && pathname === '/api/search') {
      return sendJson(res, 200, hub.search(url.searchParams.get('q') ?? ''));
    }
    if (method === 'GET' && pathname === '/api/logs') {
      const raw = Number(url.searchParams.get('limit') ?? 100);
      const roomId = url.searchParams.get('roomId') || null;
      return sendJson(res, 200, { logs: hub.listLogs({ limit: Number.isInteger(raw) ? raw : 100, roomId }) });
    }
    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'API 路由不存在' } });
  }

  function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'Method Not Allowed', { allow: 'GET, HEAD' });
    }
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { return sendText(res, 400, 'Bad path'); }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (sea?.isSea?.()) {
      const normalized = path.posix.normalize('/' + relative.replaceAll('\\', '/')).slice(1);
      if (!normalized || normalized.startsWith('..')) return sendText(res, 403, 'Forbidden');
      let raw;
      try { raw = sea.getRawAsset('dist/' + normalized); } catch { return sendText(res, 404, 'Not found'); }
      const buffer = Buffer.from(raw);
      setStaticHeaders(res);
      res.setHeader('Content-Type', MIME[path.extname(normalized).toLowerCase()] || 'application/octet-stream');
      res.setHeader('Content-Length', buffer.byteLength);
      res.setHeader('Cache-Control', 'no-cache');
      res.writeHead(200);
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(buffer);
      return;
    }
    const target = path.resolve(webRoot, relative);
    if (target !== webRoot && !target.startsWith(webRoot + path.sep)) return sendText(res, 403, 'Forbidden');
    let stat;
    try { stat = fs.statSync(target); } catch { return sendText(res, 404, 'Not found'); }
    if (!stat.isFile()) return sendText(res, 404, 'Not found');
    setStaticHeaders(res);
    res.setHeader('Content-Type', MIME[path.extname(target).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'no-cache');
    if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
    fs.createReadStream(target).on('error', () => { if (!res.headersSent) sendText(res, 500, 'Read error'); else res.destroy(); }).pipe(res);
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
  const broadcast = (payload) => {
    const data = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        try { client.send(data); } catch { /* disconnected */ }
      }
    }
  };
  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    try { ws.send(JSON.stringify({ type: 'hello', name: APP_NAME, time: hub.now() })); } catch { /* ignore */ }
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 30_000);
  heartbeat.unref?.();
  hub.on('event', broadcast);

  const server = http.createServer(async (req, res) => {
    setCommonHeaders(res);
    const currentPort = server.address()?.port ?? actualPort;
    const hostHeader = req.headers.host;
    if (!isAllowedHost(hostHeader, currentPort)) {
      return sendJson(res, 403, { error: { code: 'HOST_NOT_ALLOWED', message: '只接受本机回环地址访问' } });
    }
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, currentPort)) {
      return sendJson(res, 403, { error: { code: 'ORIGIN_NOT_ALLOWED', message: '不接受这个来源的浏览器请求' } });
    }
    let url;
    try { url = new URL(req.url || '/', `http://${hostHeader}`); } catch { return sendText(res, 400, 'Bad request'); }
    try {
      if (url.pathname === '/mcp') {
        await mcpGateway.handler(req, res);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        await routeApi(req, res, url);
        return;
      }
      serveStatic(req, res, url);
    } catch (error) {
      if (!(error instanceof AppError)) logger.error?.('[http]', error);
      if (!res.headersSent) sendJson(res, error instanceof AppError ? error.status : 500, apiErrorPayload(error));
      else res.destroy();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    const currentPort = server.address()?.port ?? actualPort;
    let url;
    try { url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`); } catch { socket.destroy(); return; }
    const originOk = Boolean(req.headers.origin) && isAllowedOrigin(req.headers.origin, currentPort);
    if (url.pathname !== '/ws' || !isAllowedHost(req.headers.host, currentPort) || !originOk) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  async function close() {
    clearInterval(heartbeat);
    hub.off('event', broadcast);
    for (const client of wss.clients) { try { client.terminate(); } catch { /* ignore */ } }
    await new Promise((resolve) => wss.close(() => resolve()));
    try { await mcpGateway.close(); } catch { /* already closed */ }
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
  }

  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') actualPort = address.port;
  });

  return { server, wss, mcpGateway, close, setPort(value) { actualPort = value; } };
}
