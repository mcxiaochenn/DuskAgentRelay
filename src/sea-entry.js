import { spawn } from 'node:child_process';
import path from 'node:path';

import { DEFAULT_PORT } from './constants.js';
import { defaultDataDir, startRelay } from './server.js';
import { createShim } from './shim.js';

const HELP = [
  'DuskAgentRelay Sidecar Core — 本地多 Agent 群聊中枢与 stdio 代理',
  '',
  'Usage:',
  '  dusk-relay-core.exe [--port 17420] [--data-dir <path>] [--demo] [--open]',
  '  dusk-relay-core.exe shim --agent <id> [--url http://127.0.0.1:17420/mcp]',
].join('\n');

function parseArgs(argv) {
  const options = { demo: false, open: false, port: DEFAULT_PORT, dataDir: defaultDataDir(), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--demo') options.demo = true;
    else if (arg === '--open') options.open = true;
    else if (arg === '--port') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error('--port 必须是 0–65535 的整数');
      options.port = value;
    } else if (arg.startsWith('--port=')) {
      const value = Number(arg.slice(7));
      if (!Number.isInteger(value) || value < 0 || value > 65535) throw new Error('--port 必须是 0–65535 的整数');
      options.port = value;
    } else if (arg === '--data-dir') options.dataDir = argv[++i];
    else if (arg.startsWith('--data-dir=')) options.dataDir = arg.slice(11);
    else throw new Error(`未知参数：${arg}`);
  }
  if (!options.dataDir) throw new Error('--data-dir 不能为空');
  return options;
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch { /* ignore */ }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'shim') {
    const shim = createShim({ argv: argv.slice(1) });
    await shim.done;
    return;
  }

  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`DuskAgentRelay: ${error.message}\n`);
    process.exit(2);
  }

  if (options.help) {
    process.stdout.write(HELP + '\n');
    process.exit(0);
  }

  const rootDir = path.dirname(process.execPath);
  let relay;
  try {
    relay = await startRelay({
      port: options.port,
      dataDir: options.dataDir,
      rootDir,
      demo: options.demo,
    });
  } catch (error) {
    if (error?.code === 'EADDRINUSE') {
      process.stderr.write(`端口 ${options.port} 已被占用。\n`);
    } else {
      process.stderr.write(`DuskAgentRelay 启动失败：${error?.message || String(error)}\n`);
    }
    process.exit(1);
  }

  process.stdout.write(`DUSK_RELAY_READY ${JSON.stringify({ url: relay.url, port: relay.port, dataDir: relay.dataDir })}\n`);
  if (options.open) openBrowser(relay.url);

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    try { await relay.close(); } catch { /* best effort */ }
    process.exit(0);
  }
  process.on('SIGINT', () => { void stop(); });
  process.on('SIGTERM', () => { void stop(); });
}

main().catch((error) => {
  process.stderr.write(`DuskAgentRelay: ${error?.message || String(error)}\n`);
  process.exit(1);
});
