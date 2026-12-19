import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { AppError, cleanInt, parseJson } from '../util.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).toLowerCase());
}

export function newWebhookSecret() {
  return randomBytes(24).toString('hex');
}

function validateTimeout(value, fallback = 30) {
  return cleanInt(value, 'timeoutSec', { min: 1, max: 120, fallback });
}

function validateAbsoluteExisting(value, field, { wantFile = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AppError(`${field} 不能为空`, { code: 'TRIGGER_CONFIG_INVALID' });
  }
  const resolved = value.trim();
  if (!path.isAbsolute(resolved)) {
    throw new AppError(`${field} 必须是绝对路径`, { code: 'TRIGGER_CONFIG_INVALID' });
  }
  let stat;
  try { stat = fs.statSync(resolved); } catch {
    throw new AppError(`${field} 指向的路径不存在：${resolved}`, { code: 'TRIGGER_CONFIG_INVALID' });
  }
  if (wantFile && !stat.isFile()) {
    throw new AppError(`${field} 必须指向一个文件`, { code: 'TRIGGER_CONFIG_INVALID' });
  }
  if (!wantFile && !stat.isDirectory()) {
    throw new AppError(`${field} 必须指向一个目录`, { code: 'TRIGGER_CONFIG_INVALID' });
  }
  return resolved;
}

/**
 * Validate a trigger update. Secrets stay inside the database and are only
 * returned by updateTrigger when a new secret is generated.
 */
export function validateTriggerConfig(input, existingConfig = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AppError('触发器配置必须是对象', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  const mode = input.mode ?? 'manual';
  if (!['manual', 'cli', 'webhook'].includes(mode)) {
    throw new AppError('mode 只能是 manual、cli 或 webhook', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  const cooldownSec = cleanInt(input.cooldownSec, 'cooldownSec', { min: 0, max: 3600, fallback: 30 });
  const maxHops = cleanInt(input.maxHops, 'maxHops', { min: 1, max: 100, fallback: 5 });
  const enabled = mode === 'manual' ? false : Boolean(input.enabled);

  if (mode === 'manual') {
    return { mode, enabled: false, cooldownSec, maxHops, config: {} };
  }

  if (mode === 'cli') {
    const raw = input.config && typeof input.config === 'object' ? input.config : {};
    const program = validateAbsoluteExisting(raw.program, 'config.program', { wantFile: true });
    if (process.platform === 'win32' && path.extname(program).toLowerCase() !== '.exe') {
      throw new AppError('Windows 下的 CLI program 必须是 .exe 绝对路径', { code: 'TRIGGER_CONFIG_INVALID' });
    }
    const shellNames = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'wscript.exe', 'cscript.exe', 'mshta.exe', 'bash.exe', 'sh.exe']);
    if (shellNames.has(path.basename(program).toLowerCase())) {
      throw new AppError('CLI program 不能是命令解释器或脚本宿主；请直接选择要运行的 .exe', { code: 'TRIGGER_CONFIG_INVALID' });
    }
    if (!Array.isArray(raw.args ?? [])) {
      throw new AppError('config.args 必须是字符串数组', { code: 'TRIGGER_CONFIG_INVALID' });
    }
    const args = raw.args ?? [];
    if (args.length > 32 || args.some((arg) => typeof arg !== 'string' || arg.length > 2000)) {
      throw new AppError('config.args 最多 32 项，每项必须是 2000 字符以内的字符串', { code: 'TRIGGER_CONFIG_INVALID' });
    }
    const cwd = validateAbsoluteExisting(raw.cwd, 'config.cwd');
    return {
      mode, enabled, cooldownSec, maxHops,
      config: { program, args: [...args], cwd, timeoutSec: validateTimeout(raw.timeoutSec) },
    };
  }

  const raw = input.config && typeof input.config === 'object' ? input.config : {};
  let url;
  try { url = new URL(raw.url); } catch {
    throw new AppError('config.url 不是有效的 URL', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  if (url.protocol !== 'http:') {
    throw new AppError('Webhook 仅支持本机 http:// 地址', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new AppError('Webhook 只允许回环地址（127.0.0.1、localhost 或 ::1）', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  if (url.username || url.password) {
    throw new AppError('Webhook URL 不能包含账号密码', { code: 'TRIGGER_CONFIG_INVALID' });
  }
  let secret = typeof raw.secret === 'string' && raw.secret.length >= 16 ? raw.secret : null;
  if (raw.rotateSecret || !secret) {
    const previous = existingConfig && typeof existingConfig.secret === 'string' ? existingConfig.secret : null;
    secret = raw.rotateSecret ? newWebhookSecret() : (previous || newWebhookSecret());
  }
  const config = { url: url.toString(), timeoutSec: validateTimeout(raw.timeoutSec), secret };
  return { mode, enabled, cooldownSec, maxHops, config };
}

export function redactTrigger(row) {
  const config = parseJson(row.config_json, {});
  const redactedConfig = { ...config };
  const hasSecret = typeof redactedConfig.secret === 'string' && redactedConfig.secret.length > 0;
  delete redactedConfig.secret;
  return {
    id: row.id,
    agentId: row.agent_id,
    mode: row.mode,
    enabled: Boolean(row.enabled),
    cooldownSec: row.cooldown_sec,
    maxHops: row.max_hops,
    config: redactedConfig,
    hasSecret,
  };
}

export function rawTriggerConfig(row) {
  return parseJson(row.config_json, {});
}
