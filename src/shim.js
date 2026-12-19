import readline from 'node:readline';

import { AGENT_ID_RE, RESERVED_AGENT_IDS } from './constants.js';

const HELP = [
  'DuskAgentRelay stdio shim',
  '',
  'Usage: relay-shim.cmd --agent <id> [--url http://127.0.0.1:17420/mcp]',
  '',
  'The shim is a transparent JSON-RPC line proxy. Start DuskAgentRelay first.',
].join('\n');

export function parseShimArgs(argv) {
  let agent = null;
  let url = 'http://127.0.0.1:17420/mcp';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--agent') {
      agent = argv[++i];
    } else if (arg.startsWith('--agent=')) {
      agent = arg.slice('--agent='.length);
    } else if (arg === '--url') {
      url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!agent) throw new Error('缺少 --agent <id>');
  agent = agent.trim().toLowerCase();
  if (!AGENT_ID_RE.test(agent) || RESERVED_AGENT_IDS.has(agent)) {
    throw new Error('--agent 只能是小写字母、数字、_、- 组成的非保留身份（不能是 human、system 或 relay）');
  }
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('--url 不是有效 URL'); }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('--url 必须指向本机 http://127.0.0.1、localhost 或 [::1]');
  }
  if (parsed.pathname === '/' || parsed.pathname === '') parsed.pathname = '/mcp';
  return { help: false, agent, url: parsed.toString() };
}

function extractSsePayloads(buffer, onData) {
  const normalized = buffer.replaceAll('\r\n', '\n');
  const events = normalized.split('\n\n');
  const rest = events.pop() ?? '';
  for (const block of events) {
    const data = block.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (data && data !== '[DONE]') onData(data);
  }
  return rest;
}

/**
 * Wire a stdio JSON-RPC stream to the stateless HTTP endpoint. No tool logic is
 * duplicated here: whatever the official HTTP server exposes is visible to the
 * stdio client through this pump.
 */
export function createShim({ argv, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, fetchImpl = globalThis.fetch }) {
  const options = parseShimArgs(argv);
  if (options.help) {
    stdout.write(HELP + '\n');
    return { done: Promise.resolve(), options };
  }
  const { agent, url } = options;
  let protocolVersion = null;
  let connectionNoticeShown = false;
  let writeChain = Promise.resolve();
  const pending = new Set();

  const writeJson = (message) => {
    writeChain = writeChain.then(() => new Promise((resolve) => {
      stdout.write(JSON.stringify(message) + '\n', () => resolve());
    }));
    return writeChain;
  };

  const emitRpcError = (id, code, message) => writeJson({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function forward(rawLine) {
    let message;
    try { message = JSON.parse(rawLine); } catch {
      await emitRpcError(null, -32700, 'Parse error: stdin 不是合法 JSON');
      return;
    }
    const isRequest = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined && message.id !== null;
    if (message.method === 'initialize' && message.params && typeof message.params.protocolVersion === 'string') {
      protocolVersion = message.params.protocolVersion;
    }
    try {
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-agent-id': agent,
        'x-agent-client': 'mcp-stdio',
        connection: 'close',
      };
      if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
      const response = await fetchImpl(url, { method: 'POST', headers, body: rawLine, signal: AbortSignal.timeout(60_000) });
      if (response.status === 202 || response.status === 204) return;
      const contentType = response.headers.get('content-type') || '';
      const text = await response.text();
      if (!response.ok) {
        let detail = text;
        try { detail = JSON.parse(text).error?.message || text; } catch { /* plain text */ }
        if (isRequest) await emitRpcError(message.id, -32000, `DuskAgentRelay 返回 HTTP ${response.status}：${detail || '无响应内容'}`);
        stderr.write(`[relay-shim] HTTP ${response.status}: ${detail || ''}\n`);
        return;
      }
      if (contentType.includes('text/event-stream')) {
        let buffer = '';
        const sendData = (data) => {
          try {
            const decoded = JSON.parse(data);
            for (const item of Array.isArray(decoded) ? decoded : [decoded]) void writeJson(item);
          } catch {
            stderr.write('[relay-shim] 忽略无法解析的 SSE data\n');
          }
        };
        for (let i = 0; i < text.length; i += 4096) {
          buffer = extractSsePayloads(buffer + text.slice(i, i + 4096), sendData);
        }
        if (buffer.trim()) {
          // Some servers omit the final blank line; process a trailing data block defensively.
          for (const block of buffer.split(/\n\n/)) {
            const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
            if (data && data !== '[DONE]') sendData(data);
          }
        }
        return;
      }
      if (!text.trim()) return;
      let decoded;
      try { decoded = JSON.parse(text); } catch {
        if (isRequest) await emitRpcError(message.id, -32700, 'DuskAgentRelay 返回了无法解析的 JSON');
        return;
      }
      for (const item of Array.isArray(decoded) ? decoded : [decoded]) {
        if (message.method === 'initialize' && item?.result && typeof item.result.protocolVersion === 'string') {
          protocolVersion = item.result.protocolVersion;
        }
        await writeJson(item);
      }
    } catch (error) {
      if (!connectionNoticeShown) {
        connectionNoticeShown = true;
        stderr.write(`[relay-shim] 无法访问 ${url}：${error?.cause?.code || error?.message || String(error)}\n[relay-shim] 请先启动 DuskAgentRelay（在仓库目录运行 pnpm demo）。\n`);
      }
      if (isRequest) {
        await emitRpcError(message.id, -32000, `无法连接 DuskAgentRelay（${url}）。请先启动本地服务。`);
      }
    }
  }

  const input = readline.createInterface({ input: stdin, crlfDelay: Infinity, terminal: false });
  input.on('line', (line) => {
    if (!line.trim()) return;
    const task = forward(line).catch((error) => {
      stderr.write(`[relay-shim] 转发失败：${error?.message || String(error)}\n`);
    }).finally(() => pending.delete(task));
    pending.add(task);
  });
  const done = new Promise((resolve) => {
    input.on('close', async () => {
      await Promise.allSettled([...pending]);
      await writeChain;
      resolve();
    });
  });
  return { done, options };
}
