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

test('CLI launcher: --help, --demo startup on an ephemeral port, graceful stop and data persisted', { timeout: 30000 }, async () => {
  const help = spawnWithFiles(['bin/dusk-agent-relay.js', '--help']);
  const helpExit = await help.exit;
  assert.equal(helpExit.code, 0);
  assert.match(fs.readFileSync(help.outPath, 'utf8'), /--demo/);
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
    const boot = await (await fetch(url + '/api/bootstrap')).json();
    assert.equal(boot.boards.length, 1);
    assert.equal(boot.cards.length, 5);
    assert.ok(boot.app.shimEntryPath.endsWith('relay-shim.js'));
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

test('CLI shim entrypoint: file-backed stdin/stdout JSON-RPC reaches real tools and identifies as mcp-stdio', { timeout: 30000 }, async (t) => {
  const env = await withRelay();
  t.after(() => env.cleanup());
  env.relay.hub.createBoard('human', { name: 'Shim bin board', workspacePath: PROJECT_ROOT });
  const messages = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-shim-test', version: '1.0.0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'board_inbox', arguments: {} } },
  ];
  const run = spawnWithFiles(['bin/relay-shim.js', '--agent', 'cli-shim', '--url', env.relay.url + '/mcp'], {
    input: messages.map((message) => JSON.stringify(message)).join('\n') + '\n',
  });
  try {
    const shimTimer = setTimeout(() => { throw new Error('shim exit timeout'); }, 8000); shimTimer.unref?.();
    const exit = await run.exit;
    clearTimeout(shimTimer);
    assert.equal(exit.code, 0, fs.readFileSync(run.errPath, 'utf8'));
    const lines = fs.readFileSync(run.outPath, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    const byId = new Map(lines.filter((line) => line.id !== undefined).map((line) => [line.id, line]));
    assert.equal(byId.get(1).result.serverInfo.name, 'DuskAgentRelay');
    assert.equal(byId.get(2).result.tools.length, 5);
    assert.equal(byId.get(3).result.structuredContent.agentId, 'cli-shim');
    const agent = env.relay.hub.listAgents().find((item) => item.id === 'cli-shim');
    assert.equal(agent.clientType, 'mcp-stdio');
    assert.equal(lines.some((line) => line.method === 'notifications/initialized'), false, 'notifications do not produce reply objects');
  } finally {
    fs.rmSync(run.dir, { recursive: true, force: true });
  }
});

test('demo script: Atlas and Forge complete a real HTTP MCP handoff', { timeout: 30000 }, async (t) => {
  const env = await withRelay({ demo: true });
  t.after(() => env.cleanup());
  const run = spawnWithFiles(['scripts/agent-demo.mjs'], { env: { ...process.env, DUSK_RELAY_URL: env.relay.url } });
  try {
    const timer = setTimeout(() => { throw new Error('agent-demo timeout'); }, 8000); timer.unref?.();
    const exit = await run.exit;
    clearTimeout(timer);
    assert.equal(exit.code, 0, fs.readFileSync(run.errPath, 'utf8'));
    const out = fs.readFileSync(run.outPath, 'utf8');
    assert.match(out, /Atlas 通过 HTTP MCP 建卡/);
    assert.match(out, /Forge 用另一个身份读收件箱/);
    assert.match(out, /完成。/);
    const created = env.relay.hub.listCards().find((card) => card.title.startsWith('Agent 实测交接 '));
    assert.ok(created);
    const detail = env.relay.hub.getCard(created.id);
    assert.equal(detail.card.columnId, 'done');
    assert.equal(detail.card.assigneeId, 'forge');
    assert.ok(detail.comments.some((comment) => comment.authorId === 'atlas' && comment.mentions.includes('forge')));
    assert.ok(detail.comments.some((comment) => comment.authorId === 'forge'));
  } finally {
    fs.rmSync(run.dir, { recursive: true, force: true });
  }
});
