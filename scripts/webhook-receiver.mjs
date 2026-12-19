#!/usr/bin/env node
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';

const host = '127.0.0.1';
const port = Number(process.env.DUSK_WEBHOOK_PORT || 8787);
const secret = process.env.DUSK_WEBHOOK_SECRET || '';

function verify(timestamp, rawBody, received) {
  if (!secret) return '未设置 DUSK_WEBHOOK_SECRET，仅打印事件';
  if (!timestamp || !received || !received.startsWith('sha256=')) return '签名头不完整';
  const expected = 'sha256=' + createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b) ? '签名有效' : '签名不匹配';
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' }).end('POST only');
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  let event = null;
  try { event = JSON.parse(raw); } catch { /* keep proof of invalid body */ }
  const verification = verify(req.headers['x-dusk-timestamp'], raw, req.headers['x-dusk-signature']);
  console.log('\n[' + new Date().toLocaleTimeString() + '] ' + verification);
  if (event) {
    console.log('  event:', event.event, '| room #' + event.roomName + ' (' + event.roomId + ') message #' + event.messageId, '| agent:', event.agentId, '| author:', event.messageAuthorName);
    console.log('  content:', String(event.contentPreview || '').replace(/\s+/g, ' ').slice(0, 190));
    console.log('  prompt:', String(event.prompt || '').replace(/\s+/g, ' ').slice(0, 240));
  } else {
    console.log('  body: ' + raw.slice(0, 200));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: verification === '签名有效' || verification.startsWith('未设置') }));
});

server.listen(port, host, () => {
  console.log('DuskAgentRelay 本地 Webhook 接收器：http://' + host + ':' + port + '/dusk-hook');
  console.log(secret ? '已启用 HMAC-SHA256 验签' : '提示：设置 DUSK_WEBHOOK_SECRET 后可以验证签名');
  console.log('按 Ctrl+C 停止。');
});

process.on('SIGINT', () => server.close(() => process.exit(0)));
