export const APP_NAME = 'DuskAgentRelay';
export const APP_VERSION = '0.1.0';
export const PACKAGE_NAME = 'dusk-agent-relay';

export const HUMAN_ID = 'human';
export const SYSTEM_ID = 'system';
export const RELAY_ID = 'relay';
export const RESERVED_AGENT_IDS = new Set([HUMAN_ID, SYSTEM_ID, RELAY_ID]);

export const DEFAULT_PORT = 17420;
export const DEFAULT_HOST = '127.0.0.1';

export const GENERAL_ROOM_ID = 'general';
export const DEFAULT_MAX_HOPS = 5;
export const DEFAULT_COOLDOWN_SEC = 30;
/** An MCP identity counts as online when it called the hub within this window. */
export const ONLINE_WINDOW_MS = 5 * 60 * 1000;

export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const AGENT_COLORS = [
  '#008D63',
  '#1C6C87',
  '#8B5E34',
  '#6C4F8E',
  '#A34D56',
  '#4F6B2F',
  '#2F6F80',
  '#855A2E',
];

export const TRIGGER_MODES = ['manual', 'cli', 'webhook'];

export const LIMITS = {
  jsonBodyBytes: 128 * 1024,
  roomName: 48,
  roomTopic: 240,
  message: 20_000,
  artifact: 500,
  artifacts: 20,
  mentions: 20,
  outputTail: 8_192,
  search: 100,
  readLimit: 100,
  readMaxChars: 60_000,
  messagesPage: 100,
};
