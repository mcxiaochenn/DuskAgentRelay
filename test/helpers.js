import fs from 'node:fs';
import path from 'node:path';

import { Hub } from '../src/core/hub.js';
import { openDatabase } from '../src/db/database.js';
import { PROJECT_ROOT, startRelay } from '../src/server.js';
import { TriggerEngine } from '../src/triggers/engine.js';

export const silentLogger = { log() {}, info() {}, warn() {}, error() {}, debug() {} };

export function createTestHub({ clock = () => new Date(), rootDir = PROJECT_ROOT, dbPath = ':memory:' } = {}) {
  const db = openDatabase(dbPath);
  const hub = new Hub(db, { clock, rootDir });
  const engine = new TriggerEngine({ db, hub, clock });
  return { db, hub, engine };
}

export function createBoardWithAgents(ctx, agentIds = ['architect', 'builder']) {
  const board = ctx.hub.createBoard('human', { name: 'Test board', workspacePath: PROJECT_ROOT });
  for (const id of agentIds) {
    ctx.hub.registerAgent(id, { clientType: 'mcp-http' });
    ctx.hub.updateAgent('human', id, { name: id[0].toUpperCase() + id.slice(1) });
  }
  return board;
}

export async function withRelay(options = {}) {
  const tempRoot = path.join(PROJECT_ROOT, '.data');
  fs.mkdirSync(tempRoot, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(tempRoot, 'test-'));
  const relay = await startRelay({ port: 0, dataDir, demo: false, logger: silentLogger, ...options });
  return {
    relay,
    dataDir,
    async cleanup() {
      try { await relay.close(); } catch { /* ignore */ }
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

export async function waitUntil(predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await predicate();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitUntil timed out');
}

export function parseToolJson(result) {
  if (result?.structuredContent) return result.structuredContent;
  const text = result?.content?.find((item) => item.type === 'text')?.text;
  return text ? JSON.parse(text) : null;
}
