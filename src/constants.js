export const APP_NAME = 'DuskAgentRelay';
export const APP_VERSION = '0.1.0';
export const PACKAGE_NAME = 'dusk-agent-relay';

export const HUMAN_ID = 'human';
export const SYSTEM_ID = 'system';
export const RESERVED_AGENT_IDS = new Set([HUMAN_ID, SYSTEM_ID]);

export const DEFAULT_PORT = 17420;
export const DEFAULT_HOST = '127.0.0.1';

export const COLUMN_IDS = ['backlog', 'in_progress', 'handoff', 'blocked', 'done'];

/** @type {{id: string, label: string, hint: string}[]} */
export const STANDARD_COLUMNS = [
  { id: 'backlog', label: '待处理', hint: '等人领取' },
  { id: 'in_progress', label: '进行中', hint: '正在推进' },
  { id: 'handoff', label: '待交接', hint: '等下一棒' },
  { id: 'blocked', label: '待人工', hint: '需要介入' },
  { id: 'done', label: '已完成', hint: '已经收尾' },
];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
export const PRIORITY_LABELS = {
  low: '低',
  normal: '普通',
  high: '高',
  urgent: '紧急',
};

/** MCP agents may move cards only along these edges. Humans are unrestricted. */
export const AGENT_TRANSITIONS = {
  backlog: ['in_progress', 'blocked'],
  in_progress: ['handoff', 'blocked'],
  handoff: ['in_progress', 'done', 'blocked'],
  blocked: [],
  done: [],
};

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
  jsonBodyBytes: 64 * 1024,
  title: 200,
  description: 50_000,
  comment: 20_000,
  artifact: 500,
  artifacts: 20,
  mentions: 20,
  outputTail: 8_192,
  search: 100,
};
