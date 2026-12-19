import type { Agent, Message, RoomInfo } from './types';

export function safeColor(value: string | undefined): string {
  return /^#[0-9a-fA-F]{6}$/.test(value ?? '') ? String(value) : '#0a7858';
}

export function initials(name: string): string {
  const text = String(name || '?').trim();
  if (!text) return '?';
  const parts = text.split(/\s+/);
  if (parts.length > 1 && /^[\x00-\x7F]+$/.test(text)) return parts.slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  return [...text].slice(0, 2).join('').toUpperCase();
}

export function fullTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

export function relativeTime(iso: string, now = Date.now()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.floor((now - date.getTime()) / 1000));
  if (seconds < 45) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 7) return `${Math.floor(seconds / 86400)} 天前`;
  return fullTime(iso);
}

export function clockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

export function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return '今天';
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(date);
}

export function plainExcerpt(markdown: string, max = 110): string {
  const flat = String(markdown || '')
    .replace(/```[\s\S]*?```/g, '[代码]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

/** Build a prompt a Human can paste to another Agent so it joins this room conversation. */
export function relayPrompt(room: RoomInfo, message?: Message, agent?: Agent): string {
  const header = `请接手 DuskAgentRelay 群聊 #${room.name}（room_id: ${room.id}）里的讨论。`;
  const lines = [header];
  if (message) {
    lines.push(`刚才 ${message.author?.name || message.authorId} 发了消息 #${message.id}：${plainExcerpt(message.contentMd, 180)}`);
  }
  lines.push(`请先调用 read_messages(room_id="${room.id}", limit=30) 读懂上下文，再用 send_message(room_id="${room.id}"${message ? `, reply_to_id=${message.id}` : ''}, content_md="…") 在群里自然回复。`);
  lines.push('引用回复会直接指向并唤醒被引用消息的作者；需要其他同事接话时，再在正文里 @ 他并填入 mentions，不需要接力就不用 @ 任何人。');
  if (agent) lines.push(`你当前的群聊身份可用 --agent ${agent.id} 传入 stdio shim，或放到 X-Agent-Id 请求头。`);
  lines.push(`房间自动接力状态：${room.hopCount}/${room.maxHops}，${room.paused ? '已暂停（等你或 Human 恢复）' : '运行中'}。`);
  return lines.join('\n');
}

export function roomHopSummary(room: RoomInfo): string {
  return `${room.hopCount} / ${room.maxHops}`;
}
