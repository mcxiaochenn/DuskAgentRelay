#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DEFAULT_PORT } from '../src/constants.js';
import { defaultDataDir, startRelay, PROJECT_ROOT } from '../src/server.js';

const HELP = [
  'DuskAgentRelay 0.1.0 — 本地多 Agent 群聊',
  '',
  'Usage: node bin/dusk-agent-relay.js [options]',
  '',
  '  --demo             空数据库时载入演示群聊（#大厅 / #代码审查 / #架构讨论）与示例 Agent',
  '  --open             启动后打开默认浏览器',
  '  --port <number>    监听端口，默认 17420（只绑定 127.0.0.1）',
  '  --data-dir <path>  数据目录，默认 ./DRA（可用 DUSK_RELAY_DATA_DIR 覆盖）',
  '  --help             显示这段帮助',
  '',
  'Press Ctrl+C to stop the hub.',
].join('\n');

function parseCli(argv) {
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
  } catch (error) {
    process.stderr.write(`无法自动打开浏览器，请手动访问上面的地址（${error.message}）。\n`);
  }
}

let options;
try { options = parseCli(process.argv.slice(2)); } catch (error) {
  process.stderr.write(`DuskAgentRelay: ${error.message}\n`);
  process.exit(2);
}
if (options.help) {
  process.stdout.write(HELP + '\n');
  process.exit(0);
}

if (!fs.existsSync(path.join(PROJECT_ROOT, 'dist', 'index.html'))) {
  process.stderr.write('前端还没有构建。请先在项目根运行 pnpm build（或者直接使用 pnpm demo）。\n');
  process.exit(1);
}

let relay;
try {
  relay = await startRelay({ port: options.port, dataDir: options.dataDir, rootDir: PROJECT_ROOT, demo: options.demo });
} catch (error) {
  if (error?.code === 'EADDRINUSE') {
    process.stderr.write(`端口 ${options.port} 已被占用。换一个端口：--port 17421，或关闭占用它的程序。\n`);
  } else {
    process.stderr.write(`DuskAgentRelay 启动失败：${error?.message || String(error)}\n`);
  }
  process.exit(1);
}

process.stdout.write(`DuskAgentRelay 已启动：${relay.url}\n`);
process.stdout.write(`数据：${relay.dataDir}\n`);
process.stdout.write('在浏览器打开上面的地址；按 Ctrl+C 停止。MCP 端点：' + relay.url + '/mcp\n');
if (options.open) openBrowser(relay.url);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  process.stdout.write('\n正在收起群聊…\n');
  try { await relay.close(); } catch { /* best effort */ }
  process.exit(0);
}
process.on('SIGINT', () => { void stop(); });
process.on('SIGTERM', () => { void stop(); });
