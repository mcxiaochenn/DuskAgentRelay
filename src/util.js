import { AGENT_ID_RE, LIMITS } from './constants.js';

export class AppError extends Error {
  constructor(message, { code = 'BAD_REQUEST', status = 400, details } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function isAppError(error) {
  return error instanceof AppError;
}

export function parseJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function nowIso(clock = () => new Date()) {
  const value = clock();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function normalizeAgentId(raw, { field = 'agent_id', reserved = false } = {}) {
  if (typeof raw !== 'string') {
    throw new AppError(`${field} 必须是字符串`, { code: 'INVALID_AGENT_ID' });
  }
  const id = raw.trim().toLowerCase();
  if (!AGENT_ID_RE.test(id)) {
    throw new AppError(`${field} 只能包含小写字母、数字、_ 和 -，长度 1–32，且以字母或数字开头`, {
      code: 'INVALID_AGENT_ID',
    });
  }
  if (!reserved && (id === 'human' || id === 'system')) {
    throw new AppError(`“${id}” 是保留身份，MCP 调用方不能使用`, { code: 'RESERVED_AGENT_ID' });
  }
  return id;
}

export function cleanText(value, field, { required = false, max = 1000 } = {}) {
  if (value == null && !required) return undefined;
  if (typeof value !== 'string') throw new AppError(`${field} 必须是字符串`, { code: 'VALIDATION_ERROR' });
  const text = value.trim();
  if (required && text.length === 0) throw new AppError(`${field} 不能为空`, { code: 'VALIDATION_ERROR' });
  if (text.length > max) throw new AppError(`${field} 不能超过 ${max} 个字符`, { code: 'VALIDATION_ERROR' });
  return text;
}

export function cleanLongText(value, field, max) {
  if (typeof value !== 'string') throw new AppError(`${field} 必须是字符串`, { code: 'VALIDATION_ERROR' });
  if (value.length > max) throw new AppError(`${field} 不能超过 ${max} 个字符`, { code: 'VALIDATION_ERROR' });
  return value;
}

export function cleanInt(value, field, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback } = {}) {
  if (value == null && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new AppError(`${field} 必须是整数`, { code: 'VALIDATION_ERROR' });
  }
  if (value < min || value > max) {
    throw new AppError(`${field} 必须在 ${min}–${max} 之间`, { code: 'VALIDATION_ERROR' });
  }
  return value;
}

export function isHexColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
}

export function truncate(value, max) {
  const text = String(value ?? '');
  return text.length <= max ? text : text.slice(0, max) + '…';
}

export function tailText(value, max = LIMITS.outputTail) {
  const text = String(value ?? '');
  return text.length <= max ? text : text.slice(-max);
}

export function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function safeJson(value, fallback) {
  return parseJson(value, fallback);
}

export function uniqueNormalizedIds(value, field, max = LIMITS.mentions, { allowReserved = false } = {}) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new AppError(`${field} 必须是字符串数组`, { code: 'VALIDATION_ERROR' });
  if (value.length > max) throw new AppError(`${field} 最多 ${max} 项`, { code: 'VALIDATION_ERROR' });
  const unique = [];
  for (const item of value) {
    const id = normalizeAgentId(item, { field, reserved: allowReserved });
    if (!unique.includes(id)) unique.push(id);
  }
  return unique;
}

export function validateArtifacts(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new AppError('artifacts 必须是路径字符串数组', { code: 'VALIDATION_ERROR' });
  if (value.length > LIMITS.artifacts) {
    throw new AppError(`artifacts 最多 ${LIMITS.artifacts} 项`, { code: 'VALIDATION_ERROR' });
  }
  return value.map((item, i) => {
    if (typeof item !== 'string') {
      throw new AppError(`artifacts[${i}] 必须是路径字符串`, { code: 'VALIDATION_ERROR' });
    }
    const path = item.trim();
    if (path.length === 0 || path.length > LIMITS.artifact) {
      throw new AppError(`artifacts[${i}] 长度必须为 1–${LIMITS.artifact}`, { code: 'VALIDATION_ERROR' });
    }
    return path;
  });
}

export function parseCardId(raw) {
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
  if (!Number.isInteger(value) || value <= 0) {
    throw new AppError('card_id 必须是正整数', { code: 'INVALID_CARD_ID' });
  }
  return value;
}

export function pickDefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
