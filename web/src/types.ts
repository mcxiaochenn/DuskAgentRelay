export type TriggerMode = 'manual' | 'cli' | 'webhook';

export interface AppInfo {
  name: string;
  version: string;
  rootDir: string;
  dataDir: string;
  port: number;
  url: string;
  nodePath: string;
  executablePath?: string;
  isPackaged?: boolean;
  shimEntryPath: string;
  shimCommandPath: string;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  avatarColor: string;
  clientType: string;
  lastSeenAt: string | null;
  builtin: boolean;
  online: boolean;
}

export interface LastMessagePreview {
  id: number;
  authorId: string;
  authorName: string;
  snippet: string;
  createdAt: string;
}

export interface RoomInfo {
  id: string;
  name: string;
  topic: string;
  hopCount: number;
  maxHops: number;
  paused: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Room extends RoomInfo {
  unreadCount: number;
  lastMessage: LastMessagePreview | null;
}

export interface ReplyPreview {
  id: number;
  authorId: string;
  authorName: string;
  snippet: string;
}

export interface Message {
  id: number;
  roomId: string;
  roomName?: string;
  authorId: string;
  replyToId: number | null;
  contentMd: string;
  mentions: string[];
  artifacts: string[];
  readBy: Record<string, boolean>;
  createdAt: string;
  author?: { id: string; name: string; role: string; avatarColor: string };
  replyTo: ReplyPreview | null;
}

export interface RoomMessagesResponse {
  room: RoomInfo;
  messages: Message[];
  hasMore?: boolean;
}

export interface TriggerConfig {
  program?: string;
  args?: string[];
  cwd?: string;
  timeoutSec?: number;
  url?: string;
}

export interface Trigger {
  id: number;
  agentId: string;
  mode: TriggerMode;
  enabled: boolean;
  cooldownSec: number;
  config: TriggerConfig;
  hasSecret: boolean;
}

export type TriggerStatus = 'queued' | 'running' | 'success' | 'failed' | 'timeout' | 'paused' | 'blocked';

export interface TriggerLog {
  id: number;
  roomId: string;
  roomName: string;
  messageId: number | null;
  triggerId: number;
  agentId: string;
  mode: TriggerMode;
  reason: string;
  status: TriggerStatus;
  stdoutTail: string;
  stderrTail: string;
  errorMsg: string;
  firedAt: string;
  durationMs: number;
  messageSnippet: string;
  messageAuthorId: string | null;
}

export interface BootstrapData {
  app: AppInfo;
  rooms: Room[];
  agents: Agent[];
  triggers: Trigger[];
  logs: TriggerLog[];
  settings: { automationPaused: boolean };
}

export interface SendMessageResponse {
  message: Message;
  triggerLogIds: number[];
  triggerResults: Array<{ logId: number; status: string; systemMessageId: number | null }>;
}

export interface SearchResults {
  query: string;
  rooms: Room[];
  messages: Array<{
    messageId: number;
    roomId: string;
    roomName: string;
    authorId: string;
    authorName: string;
    snippet: string;
    createdAt: string;
  }>;
}

export interface TriggerUpdateResponse {
  trigger: Trigger;
  revealedSecret?: string;
}

export type StreamEvent =
  | { type: 'hello'; name: string; time: string }
  | { type: 'message.created'; roomId: string; messageId?: number }
  | { type: 'room.changed'; roomId: string }
  | { type: 'room.read'; roomId: string; agentId: string }
  | { type: 'agent.changed'; agentId: string }
  | { type: 'trigger.changed'; agentId: string }
  | { type: 'trigger.log'; logId: number; roomId: string; messageId?: number; status: string }
  | { type: 'settings.changed'; key: string; value: boolean };
