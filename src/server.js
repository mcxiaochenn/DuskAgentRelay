import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_HOST, DEFAULT_PORT } from './constants.js';
import { Hub } from './core/hub.js';
import { openDatabase } from './db/database.js';
import { seedDemo } from './demo.js';
import { createRelayHttpServer } from './http/app.js';
import { TriggerEngine } from './triggers/engine.js';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function defaultDataDir() {
  if (process.env.DUSK_RELAY_DATA_DIR) return path.resolve(process.env.DUSK_RELAY_DATA_DIR);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DuskAgentRelay');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'DuskAgentRelay');
}

export async function startRelay({
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  dataDir = defaultDataDir(),
  rootDir = PROJECT_ROOT,
  demo = false,
  logger = console,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const db = openDatabase(path.join(resolvedDataDir, 'relay.db'));
  const hub = new Hub(db, { rootDir });
  const engine = new TriggerEngine({ db, hub });
  if (demo) seedDemo(hub);
  const app = createRelayHttpServer({ hub, engine, rootDir, dataDir: resolvedDataDir, logger, port, host });
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      app.server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      app.server.off('error', onError);
      resolve();
    };
    app.server.once('error', onError);
    app.server.once('listening', onListening);
    app.server.listen(port, host);
  }).catch(async (error) => {
    try { await app.close(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    throw error;
  });
  const address = app.server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  app.setPort(actualPort);
  const url = `http://${host}:${actualPort}`;
  logger.log?.(`[DuskAgentRelay] ${url}  ·  数据目录 ${resolvedDataDir}`);
  let closed = false;
  return {
    url, port: actualPort, host, dataDir: resolvedDataDir, rootDir, db, hub, engine, app,
    server: app.server,
    async close() {
      if (closed) return;
      closed = true;
      await app.close();
      await Promise.race([engine.waitForIdle(), new Promise((resolve) => setTimeout(resolve, 1500))]);
      try { db.close(); } catch { /* ignore */ }
    },
  };
}
