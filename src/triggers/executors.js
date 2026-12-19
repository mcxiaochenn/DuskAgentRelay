import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LIMITS } from '../constants.js';
import { tailText } from '../util.js';

function renderArg(template, payload) {
  const placeholders = {
    room_id: payload.roomId, message_id: payload.messageId, agent_id: payload.agentId,
    prompt: payload.prompt, room_name: payload.roomName, reason: payload.reason, author_id: payload.authorId,
  };
  return template.replace(/\{(room_id|message_id|agent_id|prompt|room_name|reason|author_id)\}/g, (_, key) => String(placeholders[key] ?? ''));
}

export function buildWakePrompt({ roomId, roomName, messageId, agentId, authorName, reason }) {
  const why = reason === 'mentioned' ? '有人在群里 @ 了你' : '群里有一条需要你查看的新消息';
  return [
    `DuskAgentRelay 群聊 #${roomName}（room_id: ${roomId}）里，${authorName || '一位成员'} 的消息 #${messageId} ${why}（目标 Agent：${agentId}）。`,
    `请调用 read_messages(room_id="${roomId}", limit=30) 读上下文，再用 send_message(room_id="${roomId}", reply_to_id=${messageId}, content_md="…") 直接在群里回复。`,
    '需要下一棒时就在消息里 @ 对方；不需要接力时不用 @ 任何人。',
  ].join('\n');
}

/**
 * CLI mode deliberately has no shell: arguments are an argv array and placeholders
 * are substituted inside a single argument, never concatenated into a command string.
 */
export function runCliTrigger(config, payload, { spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer = null;
    let tmpDir = null;
    let outFd = null;
    let errFd = null;
    let outPath = null;
    let errPath = null;
    const readOutcomeTails = () => {
      let stdout = '';
      let stderr = '';
      try { stdout = fs.readFileSync(outPath, 'utf8'); } catch { /* no output file */ }
      try { stderr = fs.readFileSync(errPath, 'utf8'); } catch { /* no error file */ }
      return { stdoutTail: tailText(stdout), stderrTail: tailText(stderr) };
    };
    const cleanup = () => {
      for (const fd of [outFd, errFd]) {
        if (fd != null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
      }
      outFd = null; errFd = null;
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ } }
      tmpDir = null;
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanup();
      resolve(outcome);
    };
    let child;
    try {
      const args = (config.args ?? []).map((arg) => renderArg(arg, payload));
      // File-backed stdio avoids named-pipe restrictions in sandboxed Windows
      // sessions and also keeps output bounded before it reaches SQLite.
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dusk-relay-cli-'));
      outPath = path.join(tmpDir, 'stdout.log');
      errPath = path.join(tmpDir, 'stderr.log');
      outFd = fs.openSync(outPath, 'w');
      errFd = fs.openSync(errPath, 'w');
      child = spawnImpl(config.program, args, {
        cwd: config.cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      });
      fs.closeSync(outFd); outFd = null;
      fs.closeSync(errFd); errFd = null;
    } catch (error) {
      finish({ status: 'failed', stdoutTail: '', stderrTail: '', error: `无法启动 CLI：${error?.message || String(error)}` });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* process already gone */ }
    }, (config.timeoutSec ?? 30) * 1000);
    timer.unref?.();
    child.on('error', (error) => {
      finish({
        status: 'failed', ...readOutcomeTails(),
        error: `无法启动 CLI：${error.message}`,
      });
    });
    child.on('close', (code, signal) => {
      const tails = readOutcomeTails();
      if (timedOut) {
        finish({
          status: 'timeout', ...tails,
          error: `CLI 超过 ${config.timeoutSec ?? 30} 秒未结束，已终止`,
        });
      } else if (code === 0) {
        finish({ status: 'success', ...tails, error: '' });
      } else {
        finish({
          status: 'failed', ...tails,
          error: `CLI 退出码 ${code ?? 'null'}${signal ? `，信号 ${signal}` : ''}`,
        });
      }
    });
  });
}

export function signWebhook(secret, timestamp, body) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export async function sendWebhookTrigger(config, payload, { fetchImpl = globalThis.fetch } = {}) {
  const event = 'message.mentioned';
  const body = JSON.stringify({ event, ...payload });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = signWebhook(config.secret, timestamp, body);
  try {
    const response = await fetchImpl(config.url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'DuskAgentRelay/0.2 webhook',
        'x-dusk-event': event,
        'x-dusk-timestamp': timestamp,
        'x-dusk-signature': `sha256=${signature}`,
      },
      body,
      signal: AbortSignal.timeout((config.timeoutSec ?? 30) * 1000),
    });
    const text = await response.text();
    const responseTail = tailText(text, 1024);
    if (!response.ok) {
      return {
        status: 'failed', stdoutTail: responseTail, stderrTail: '',
        error: `Webhook 返回 HTTP ${response.status}`,
      };
    }
    return { status: 'success', stdoutTail: responseTail, stderrTail: '', error: '' };
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return {
      status: isTimeout ? 'timeout' : 'failed', stdoutTail: '', stderrTail: '',
      error: isTimeout
        ? `Webhook 超过 ${config.timeoutSec ?? 30} 秒未返回`
        : `Webhook 请求失败：${error?.cause?.code || error?.message || String(error)}`,
    };
  }
}
