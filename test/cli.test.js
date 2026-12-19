import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';

import { PROJECT_ROOT, startRelay } from '../src/server.js';
import { silentLogger, waitUntil, withRelay } from './helpers.js';

function spawnWithFiles(args, { cwd = PROJECT_ROOT, input = '', env = process.env } = {}) {
  fs.mkdirSync(path.join(PROJECT_ROOT, '.data'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.data', 'spawn-'));
  const inPath = path.join(dir, 'stdin.txt');
  const outPath = path.join(dir, 'stdout.txt');
  const errPath = path.join(dir, 'stderr.txt');
  fs.writeFileSync(inPath, input);
  const inFd = fs.openSync(inPath, 'r');
  const outFd = fs.openSync(outPath, 'a');
  const errFd = fs.openSync(errPath, 'a');
  const child = spawn(process.execPath, args, { cwd, env, shell: false, windowsHide: true, stdio: [inFd, outFd, errFd] });
  fs.closeSync(inFd); fs.closeSync(outFd); fs.closeSync(errFd);
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, exit, dir, outPath, errPath };
}

test('CLI launcher: --help, --demo starts the chat on an ephemeral port, stops gracefully and persists data', { timeout: 30000 }, async () => {
  const help = spawnWithFiles(['bin/dusk-agent-relay.js', '--help']);
  const helpExit = await help.exit;
  assert.equal(helpExit.code, 0);
  const helpText = fs.readFileSync(help.outPath, 'utf8');
  assert.match(helpText, /--demo/);
  assert.match(helpText, /群聊/);
  assert.match(helpText, /0\.1\.0/);
  fs.rmSync(help.dir, { recursive: true, force: true });

  fs.mkdirSync(path.join(PROJECT_ROOT, '.data'), { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.data', 'cli-relay-'));
  const run = spawnWithFiles(['bin/dusk-agent-relay.js', '--demo', '--port', '0', '--data-dir', dataDir]);
  try {
    let url = null;
    await waitUntil(() => {
      const out = fs.readFileSync(run.outPath, 'utf8');
      const match = out.match(/已启动：(http:\/\/127\.0\.0\.1:\d+)/);
      if (match) { url = match[1]; return true; }
      return false;
    }, { timeoutMs: 8000 });
    const health = await (await fetch(url + '/api/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.version, '0.1.0');
    const boot = await (await fetch(url + '/api/bootstrap')).json();
    assert.deepEqual(boot.rooms.map((room) => room.id), ['general', 'code-review', 'architecture']);
    assert.equal(boot.rooms.find((room) => room.id === 'architecture').paused, true);
    assert.equal(boot.rooms.find((room) => room.id === 'general').unreadCount, 1);
    assert.ok(boot.app.shimEntryPath.endsWith('relay-shim.js'));
    assert.equal(boot.triggers.length, 2);
    const page = await (await fetch(url + '/')).text();
    assert.match(page, /DuskAgentRelay/);
    run.child.kill('SIGTERM');
    const stopTimer = setTimeout(() => { throw new Error('CLI stop timeout'); }, 8000); stopTimer.unref?.();
    const stopped = await run.exit;
    clearTimeout(stopTimer);
    assert.ok(stopped.code === 0 || stopped.signal === 'SIGTERM', JSON.stringify(stopped));
    assert.match(fs.readFileSync(run.outPath, 'utf8'), /Ctrl\+C 停止/);
    assert.equal(fs.existsSync(path.join(dataDir, 'relay.db')), true);
  } finally {
    try { run.child.kill('SIGKILL'); } catch { /* already stopped */ }
    fs.rmSync(run.dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI shim entrypoint: file-backed JSON-RPC sees four chat tools and identifies as mcp-stdio', { timeout: 30000 }, async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-shim-test', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } },
  ];
  const run = spawnWithFiles(['bin/relay-shim.js', '--agent', 'cli-shim', '--url', env.relay.url + '/mcp'], {
    input: messages.map((message) => JSON.stringify(message)).join('\n') + '\n',
  });
  try {
    const exit = await run.exit;
    assert.equal(exit.code, 0, fs.readFileSync(run.errPath, 'utf8'));
    const lines = fs.readFileSync(run.outPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const byId = new Map(lines.filter((line) => line.id !== undefined).map((line) => [line.id, line]));
    assert.equal(byId.get(1).result.serverInfo.name, 'DuskAgentRelay');
    assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name).sort(), ['create_room', 'list_rooms', 'read_messages', 'send_message']);
    assert.equal(byId.get(3).result.structuredContent.actor_id, 'cli-shim');
    assert.equal(byId.get(3).result.structuredContent.rooms[0].room_id, 'general');
    const agent = env.relay.hub.listAgents().find((item) => item.id === 'cli-shim');
    assert.equal(agent.clientType, 'mcp-stdio');
    assert.equal(lines.some((line) => line.method === 'notifications/initialized'), false, 'notifications do not produce reply objects');
  } finally {
    fs.rmSync(run.dir, { recursive: true, force: true });
  }
});

test('demo script: Atlas and Forge complete a real HTTP MCP room conversation', { timeout: 30000 }, async (t) => {
  const env = await withRelay({ demo: true });
  t.after(() => env.cleanup());
  const run = spawnWithFiles(['scripts/agent-demo.mjs'], { env: { ...process.env, DUSK_RELAY_URL: env.relay.url } });
  try {
    const exit = await run.exit;
    assert.equal(exit.code, 0, fs.readFileSync(run.errPath, 'utf8'));
    const out = fs.readFileSync(run.outPath, 'utf8');
    assert.match(out, /Atlas 通过 HTTP MCP 创建群聊/);
    assert.match(out, /Forge 用另一个身份看到未读/);
    assert.match(out, /Atlas 读到了 Forge 的引用回复/);
    assert.match(out, /完成。/);
    const created = env.relay.hub.listRooms().find((room) => room.name.startsWith('Agent 实测 '));
    assert.ok(created, 'demo should create a real new room via MCP');
    const messages = env.relay.hub.listMessages(created.id).messages;
    assert.equal(messages.length, 2);
    assert.equal(messages[0].authorId, 'atlas');
    assert.ok(messages[0].mentions.includes('forge'));
    assert.equal(messages[1].authorId, 'forge');
    assert.equal(messages[1].replyToId, messages[0].id);
    assert.ok(messages[1].mentions.includes('atlas'));
  } finally {
    fs.rmSync(run.dir, { recursive: true, force: true });
  }
});
