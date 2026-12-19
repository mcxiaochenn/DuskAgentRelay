import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { api } from './api';
import type { Agent, BootstrapData, Message, Room, RoomMessagesResponse, SearchResults, SendMessageResponse, StreamEvent, TriggerLog } from './types';
import { clockTime, dayLabel, fullTime, plainExcerpt, relayPrompt, relativeTime } from './format';
import { applyTheme, cycleThemeMode, initTheme, subscribeSystemTheme, themeLabel, transitionTheme } from './theme';
import type { ResolvedTheme, ThemeMode } from './theme';
import { Composer } from './components/Composer';
import type { ComposerValue } from './components/Composer';
import { ConsoleModal } from './components/ConsoleModal';
import { Icon } from './components/Icons';
import { MessageItem } from './components/MessageItem';
import { RoomModal } from './components/RoomModal';
import { Sidebar } from './components/Sidebar';

type Overlay = { type: 'room-form'; room: Room | null } | { type: 'console'; tab?: 'access' | 'automation' | 'logs' } | null;
type ToastKind = 'success' | 'error' | 'info';
interface ToastItem { id: number; message: string; kind: ToastKind }
type TimelineEntry = { kind: 'message'; timestamp: number; message: Message } | { kind: 'log'; timestamp: number; log: TriggerLog };

const STATUS_LABELS: Record<string, string> = { queued: '排队中', running: '执行中', success: '已送达', failed: '失败', timeout: '超时', paused: '已暂停', blocked: '被熔断' };

function newComposer(): ComposerValue { return { content: '', replyToId: null, artifacts: [] }; }

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
}

function deriveMentions(content: string, agents: Agent[]): string[] {
  const found = new Set<string>();
  for (const agent of agents) {
    for (const token of [agent.name, agent.id]) {
      if (!token) continue;
      const pattern = new RegExp('(^|[^A-Za-z0-9_-])@' + escapeRegExp(token) + '(?![A-Za-z0-9_-])', 'i');
      if (pattern.test(content)) { found.add(agent.id); break; }
    }
  }
  return [...found];
}

function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 40 40" aria-hidden="true">
      <rect x="1" y="1" width="38" height="38" rx="12" fill="#12372b" stroke="#4b806d" strokeWidth="1" />
      <path d="M11 26c4-10 14-14 20-12" fill="none" stroke="#b8f4dc" strokeWidth="2" strokeLinecap="round" />
      <circle cx="11" cy="26" r="3.4" fill="#f2f5ef" />
      <circle cx="29" cy="14" r="3.4" fill="#e6b16a" />
      <path d="M17 25.5h7M20 17v5" stroke="#b8f4dc" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function LogEvent({ log, agents }: { log: TriggerLog; agents: Agent[] }) {
  const target = agents.find((agent) => agent.id === log.agentId);
  const label = STATUS_LABELS[log.status] || log.status;
  const warning = ['failed', 'timeout', 'blocked'].includes(log.status);
  return (
    <div className={'timeline-event event-log' + (warning ? ' is-warning' : '')} data-log-id={log.id} data-log-status={log.status}>
      <span className="timeline-event-icon" aria-hidden="true"><Icon name={warning ? 'alert' : 'plug'} size={15} /></span>
      <div className="timeline-event-body">
        <span className="timeline-event-author">@Relay</span>
        <span className="log-event-text">
          {log.reason === 'replied' ? '引用唤醒' : '唤醒'} <strong>@{target?.name || log.agentId}</strong> · {log.mode === 'webhook' ? 'Webhook' : log.mode === 'cli' ? 'CLI' : log.mode} · <span className="log-event-status">{label}</span>{log.durationMs > 0 ? ' · ' + log.durationMs + ' ms' : ''}
        </span>
        {log.errorMsg && <span className="log-event-error">{plainExcerpt(log.errorMsg, 150)}</span>}
      </div>
      <time className="timeline-event-time" dateTime={log.firedAt} title={fullTime(log.firedAt)}>{clockTime(log.firedAt)}</time>
    </div>
  );
}

function SearchPopover({ query, loading, error, results, onOpenMessage, onOpenRoom }: {
  query: string; loading: boolean; error: string; results: SearchResults | null;
  onOpenMessage: (roomId: string, messageId: number) => void; onOpenRoom: (roomId: string) => void;
}) {
  const q = query.trim();
  return (
    <div className="search-pop" id="search-pop" role="dialog" aria-label="搜索结果">
      {!q && <div className="search-empty">搜房间主题，或搜群聊里的任意一句话。</div>}
      {q && loading && <div className="search-empty">正在翻群聊…</div>}
      {q && !loading && error && <div className="search-empty">{error}</div>}
      {q && !loading && !error && results && results.rooms.length === 0 && results.messages.length === 0 && (
        <div className="search-empty">没有找到与“{q}”相关的群聊或消息。</div>
      )}
      {q && !loading && !error && results && results.rooms.length > 0 && (
        <>
          <div className="search-group-label">群聊</div>
          {results.rooms.map((room) => (
            <button key={room.id} type="button" className="search-result" data-action="search-room" onClick={() => onOpenRoom(room.id)}>
              <strong>#{room.name}</strong>
              <span>{room.topic || '还没有群主题'}</span>
            </button>
          ))}
        </>
      )}
      {q && !loading && !error && results && results.messages.length > 0 && (
        <>
          <div className="search-group-label">消息</div>
          {results.messages.map((hit) => (
            <button key={hit.messageId} type="button" className="search-result" data-action="search-message" onClick={() => onOpenMessage(hit.roomId, hit.messageId)}>
              <strong>#{hit.roomName} · {hit.authorName} <span className="search-result-time">{relativeTime(hit.createdAt)}</span></strong>
              <span>{hit.snippet}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}

export default function App() {
  const [data, setData] = useState<BootstrapData | null>(null);
  const [booted, setBooted] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [activeRoomId, setActiveRoomId] = useState<string>(() => {
    try { return localStorage.getItem('dusk.relay.room') || 'general'; } catch { return 'general'; }
  });
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesRoomId, setMessagesRoomId] = useState<string | null>(null);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [roomLogs, setRoomLogs] = useState<TriggerLog[]>([]);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [themeState, setThemeState] = useState<{ mode: ThemeMode; resolved: ResolvedTheme }>(() => initTheme());
  const [composer, setComposer] = useState<ComposerValue>(newComposer);
  const [sending, setSending] = useState(false);
  const [wsStatus, setWsStatus] = useState<'connecting' | 'online' | 'offline'>('connecting');
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [searchResults, setSearchResults] = useState<SearchResults | null>(null);
  const [jumpMessageId, setJumpMessageId] = useState<number | null>(null);
  const [highlightMessageId, setHighlightMessageId] = useState<number | null>(null);

  const activeRoomRef = useRef(activeRoomId);
  const bootedRef = useRef(booted);
  const overlayRef = useRef<Overlay>(overlay);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const searchSeqRef = useRef(0);
  const messagesSeqRef = useRef(0);
  const toastIdRef = useRef(0);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const prevRoomRef = useRef<string | null>(null);
  const prevCountRef = useRef(0);
  const reloadBootstrapRef = useRef<(silent?: boolean) => Promise<BootstrapData | null>>(async () => null);
  const loadMessagesRef = useRef<(roomId: string) => Promise<void>>(async () => {});
  activeRoomRef.current = activeRoomId;
  bootedRef.current = booted;
  overlayRef.current = overlay;

  const currentRoom = data?.rooms.find((room) => room.id === activeRoomId) || data?.rooms[0] || null;
  const agents = data?.agents ?? [];
  const replyTargetMessage = composer.replyToId != null ? messages.find((message) => message.id === composer.replyToId) ?? null : null;
  const paused = data?.settings.automationPaused ?? false;

  const pushToast = useCallback((message: string, kind: ToastKind = 'success') => {
    const id = ++toastIdRef.current;
    setToasts((list) => [...list, { id, message, kind }]);
    window.setTimeout(() => setToasts((list) => list.filter((toast) => toast.id !== id)), kind === 'error' ? 5200 : 3200);
  }, []);

  const copyText = useCallback(async (text: string, okMessage = '已复制到剪贴板') => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const helper = document.createElement('textarea');
        helper.value = text; helper.style.position = 'fixed'; helper.style.opacity = '0';
        document.body.appendChild(helper); helper.select();
        const ok = document.execCommand('copy'); helper.remove();
        if (!ok) throw new Error('copy rejected');
      }
      pushToast(okMessage, 'success');
    } catch { pushToast('浏览器没有允许复制，请手动选择文本复制。', 'error'); }
  }, [pushToast]);

  const reloadBootstrap = useCallback(async (silent = true): Promise<BootstrapData | null> => {
    try {
      const fresh = await api<BootstrapData>('/api/bootstrap');
      setData(fresh);
      if (!fresh.rooms.some((room) => room.id === activeRoomRef.current) && fresh.rooms.length > 0) {
        const fallback = fresh.rooms[0].id;
        activeRoomRef.current = fallback;
        setActiveRoomId(fallback);
        try { localStorage.setItem('dusk.relay.room', fallback); } catch { /* ignore */ }
      }
      return fresh;
    } catch (error) {
      if (!silent) pushToast(error instanceof Error ? error.message : '读取群聊失败', 'error');
      return null;
    }
  }, [pushToast]);
  reloadBootstrapRef.current = reloadBootstrap;

  const markVisibleRoomRead = useCallback(async (roomId: string) => {
    if (typeof document !== 'undefined' && document.hidden) return;
    try {
      await api('/api/rooms/' + encodeURIComponent(roomId) + '/read', { method: 'POST', body: {} });
      setData((previous) => previous ? { ...previous, rooms: previous.rooms.map((room) => room.id === roomId ? { ...room, unreadCount: 0 } : room) } : previous);
    } catch { /* read receipt failure must not hide messages */ }
  }, []);

  const loadMessages = useCallback(async (roomId: string): Promise<void> => {
    const seq = ++messagesSeqRef.current;
    try {
      const [result, logsResult] = await Promise.all([
        api<RoomMessagesResponse>('/api/rooms/' + encodeURIComponent(roomId) + '/messages?limit=200'),
        api<{ logs: TriggerLog[] }>('/api/logs?roomId=' + encodeURIComponent(roomId) + '&limit=100').catch(() => null),
      ]);
      if (seq !== messagesSeqRef.current || activeRoomRef.current !== roomId) return;
      setMessages(result.messages);
      setHasMoreMessages(Boolean(result.hasMore));
      if (logsResult) setRoomLogs(logsResult.logs);
      setMessagesRoomId(roomId);
      setLoadingMessages(false);
      await markVisibleRoomRead(roomId);
    } catch (error) {
      if (seq !== messagesSeqRef.current || activeRoomRef.current !== roomId) return;
      setLoadingMessages(false);
      pushToast(error instanceof Error ? error.message : '读取消息失败', 'error');
    }
  }, [markVisibleRoomRead, pushToast]);
  loadMessagesRef.current = loadMessages;

  const loadOlderMessages = useCallback(async () => {
    if (!activeRoomRef.current || loadingOlder || messages.length === 0) return;
    const roomId = activeRoomRef.current;
    const oldestId = messages[0].id;
    setLoadingOlder(true);
    try {
      const result = await api<RoomMessagesResponse>('/api/rooms/' + encodeURIComponent(roomId) + '/messages?beforeId=' + oldestId + '&limit=100');
      if (activeRoomRef.current !== roomId) return;
      setMessages((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        const older = result.messages.filter((item) => !seen.has(item.id));
        return [...older, ...previous];
      });
      setHasMoreMessages(Boolean(result.hasMore));
    } catch (error) {
      pushToast(error instanceof Error ? error.message : '加载更早消息失败', 'error');
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, messages, pushToast]);

  const loadInitial = useCallback(async () => {
    setLoadError('');
    try {
      const fresh = await api<BootstrapData>('/api/bootstrap');
      setData(fresh);
      let remembered = 'general';
      try { remembered = localStorage.getItem('dusk.relay.room') || 'general'; } catch { /* ignore */ }
      const target = fresh.rooms.some((room) => room.id === remembered)
        ? remembered
        : fresh.rooms.find((room) => room.id === 'general')?.id || fresh.rooms[0]?.id || 'general';
      activeRoomRef.current = target;
      setActiveRoomId(target);
      bootedRef.current = true;
      setBooted(true);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : '读取本地群聊失败');
    }
  }, []);

  useEffect(() => { void loadInitial(); }, [loadInitial]);

  // Keep 'auto' theme synchronized with OS color scheme changes.
  useEffect(() => {
    if (themeState.mode !== 'auto') return undefined;
    return subscribeSystemTheme(() => {
      const resolved = applyTheme('auto');
      setThemeState({ mode: 'auto', resolved });
    });
  }, [themeState.mode]);

  // Mark active room as read when user returns to a previously hidden tab.
  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden && bootedRef.current && activeRoomRef.current) {
        void markVisibleRoomRead(activeRoomRef.current);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [markVisibleRoomRead]);

  // Load (and read) the active room whenever it changes or after the initial bootstrap.
  useEffect(() => {
    if (!booted) return undefined;
    const roomId = activeRoomId;
    setLoadingMessages(true);
    setMessages([]);
    setRoomLogs([]);
    setHasMoreMessages(false);
    setMessagesRoomId(null);
    setHighlightMessageId(null);
    void loadMessagesRef.current(roomId);
    return undefined;
  }, [activeRoomId, booted]);

  // WebSocket live updates: debounce a snapshot + active timeline refresh.
  useEffect(() => {
    let disposed = false;
    let socket: WebSocket | null = null;
    let attempt = 0;
    let reconnectTimer = 0;
    let refreshTimer = 0;
    const refresh = () => {
      window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void (async () => {
          await reloadBootstrapRef.current(true);
          if (bootedRef.current && activeRoomRef.current) await loadMessagesRef.current(activeRoomRef.current);
        })();
      }, 80);
    };
    const connect = () => {
      if (disposed) return;
      setWsStatus(attempt === 0 ? 'connecting' : 'offline');
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(protocol + '//' + window.location.host + '/ws');
      } catch {
        reconnectTimer = window.setTimeout(connect, 1000);
        return;
      }
      socket.onopen = () => {
        const isReconnect = attempt > 0;
        attempt = 0;
        setWsStatus('online');
        if (isReconnect) {
          void reloadBootstrapRef.current(true).then(() => { if (bootedRef.current) void loadMessagesRef.current(activeRoomRef.current); });
        }
      };
      socket.onmessage = (event) => {
        let parsed: StreamEvent;
        try { parsed = JSON.parse(String(event.data)) as StreamEvent; } catch { return; }
        if (parsed.type === 'hello') return;
        if (parsed.type === 'room.read' && parsed.agentId === 'human') return;
        refresh();
      };
      socket.onclose = () => {
        if (disposed) return;
        setWsStatus('offline');
        const delay = Math.min(1000 * (2 ** Math.min(attempt, 4)), 10000);
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      socket.onerror = () => { try { socket?.close(); } catch { /* ignore */ } };
    };
    connect();
    return () => { disposed = true; window.clearTimeout(reconnectTimer); window.clearTimeout(refreshTimer); try { socket?.close(); } catch { /* ignore */ } };
  }, []);

  // Search is debounced; stale responses are ignored.
  useEffect(() => {
    if (!searchOpen) return undefined;
    const q = searchQuery.trim();
    first: {
      if (!q) { setSearchResults(null); setSearchLoading(false); setSearchError(''); break first; }
    }
    if (!q) return undefined;
    setSearchLoading(true);
    setSearchError('');
    const seq = ++searchSeqRef.current;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result = await api<SearchResults>('/api/search?q=' + encodeURIComponent(q));
          if (seq === searchSeqRef.current) { setSearchResults(result); setSearchLoading(false); }
        } catch (error) {
          if (seq === searchSeqRef.current) { setSearchLoading(false); setSearchError(error instanceof Error ? error.message : '搜索失败'); }
        }
      })();
    }, 170);
    return () => window.clearTimeout(timer);
  }, [searchQuery, searchOpen]);

  // Close search popover on outside pointer.
  useEffect(() => {
    if (!searchOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (searchBoxRef.current && event.target instanceof Node && !searchBoxRef.current.contains(event.target)) setSearchOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [searchOpen]);

  // Escape closes overlay/search, '/' focuses search.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (overlayRef.current) { setOverlay(null); return; }
        if (searchOpen) { setSearchOpen(false); searchInputRef.current?.blur(); }
      }
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !overlayRef.current) {
        const active = document.activeElement;
        const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || (active as HTMLElement).isContentEditable);
        if (!typing) { event.preventDefault(); searchInputRef.current?.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [searchOpen]);

  // Modal focus trap + body scroll lock while an overlay is open.
  useEffect(() => {
    if (!overlay) { document.body.classList.remove('has-overlay'); return undefined; }
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.classList.add('has-overlay');
    const timer = window.setTimeout(() => {
      const root = document.querySelector<HTMLElement>('#overlay-root .overlay');
      const target = root?.querySelector<HTMLElement>('[data-autofocus], [autofocus]') || root?.querySelector<HTMLElement>('input, button, textarea, select') || root;
      target?.focus({ preventScroll: true });
    }, 0);
    const onTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const overlayRoot = document.getElementById('overlay-root');
      const focusable = overlayRoot ? Array.from(overlayRoot.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')) : [];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', onTab);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onTab);
      document.body.classList.remove('has-overlay');
      const previous = previousFocusRef.current;
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [overlay]);

  // Scroll behavior: jump to the newest messages when opening a room or when pinned to the bottom.
  useEffect(() => {
    if (messagesRoomId !== activeRoomId) return;
    const el = timelineRef.current;
    if (!el) return;
    const changedRoom = prevRoomRef.current !== activeRoomId;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 220;
    const grew = messages.length > prevCountRef.current;
    if (changedRoom) {
      if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'instant' as ScrollBehavior });
      else el.scrollTop = el.scrollHeight;
    } else if (nearBottom || (grew && messages[messages.length - 1]?.authorId === 'human')) {
      el.scrollTop = el.scrollHeight;
    }
    prevRoomRef.current = activeRoomId;
    prevCountRef.current = messages.length;
  }, [messages, messagesRoomId, activeRoomId]);

  // Scroll to + flash a message selected from search or a notification.
  useEffect(() => {
    if (jumpMessageId == null || messagesRoomId !== activeRoomId) return undefined;
    const targetId = jumpMessageId;
    const timer = window.setTimeout(() => {
      const element = document.getElementById('message-' + targetId);
      if (element && typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setHighlightMessageId(targetId);
      setJumpMessageId(null);
      window.setTimeout(() => setHighlightMessageId((current) => current === targetId ? null : current), 2800);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [jumpMessageId, messages, messagesRoomId, activeRoomId]);

  useEffect(() => {
    if (currentRoom) document.title = '#' + currentRoom.name + ' · DuskAgentRelay';
  }, [currentRoom]);

  const selectRoom = useCallback((roomId: string) => {
    setSidebarOpen(false);
    setSearchOpen(false);
    if (roomId === activeRoomRef.current) return;
    activeRoomRef.current = roomId;
    setActiveRoomId(roomId);
    try { localStorage.setItem('dusk.relay.room', roomId); } catch { /* ignore */ }
    setComposer(newComposer());
    setJumpMessageId(null);
    setHighlightMessageId(null);
  }, []);

  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    for (const message of messages) entries.push({ kind: 'message', timestamp: Date.parse(message.createdAt), message });
    const logsSource = roomLogs.length > 0 ? roomLogs : (data?.logs.filter((log) => log.roomId === activeRoomId) ?? []);
    for (const log of logsSource) if (log.roomId === activeRoomId) entries.push({ kind: 'log', timestamp: Date.parse(log.firedAt), log });
    entries.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      if (a.kind === 'message' && b.kind === 'message') return a.message.id - b.message.id;
      if (a.kind === 'log' && b.kind === 'log') return a.log.id - b.log.id;
      return a.kind === 'message' ? -1 : 1;
    });
    return entries;
  }, [messages, roomLogs, data, activeRoomId]);

  function handleCycleTheme(event: ReactMouseEvent<HTMLButtonElement>) {
    const nextMode = cycleThemeMode(themeState.mode);
    const rect = event.currentTarget.getBoundingClientRect();
    const origin = rect.width > 0 ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : undefined;
    const resolved = transitionTheme(nextMode, origin);
    setThemeState({ mode: nextMode, resolved });
  }

  async function toggleGlobalPause() {
    try {
      await api('/api/settings/automation', { method: 'PATCH', body: { paused: !paused } });
      await reloadBootstrap(true);
      pushToast(!paused ? '全局自动触发已暂停；正在跑的投递不会被终止。' : '全局自动触发已恢复；被拦下的旧消息不会补发。', !paused ? 'info' : 'success');
    } catch (error) { pushToast(error instanceof Error ? error.message : '切换失败', 'error'); }
  }

  async function pauseCurrentRoom() {
    if (!currentRoom) return;
    try {
      await api('/api/rooms/' + encodeURIComponent(currentRoom.id) + '/pause', { method: 'POST', body: {} });
      await Promise.all([reloadBootstrap(true), loadMessages(activeRoomRef.current)]);
      pushToast('已暂停本房间的自动接力');
    } catch (error) { pushToast(error instanceof Error ? error.message : '暂停失败', 'error'); }
  }

  async function resetCurrentRoom() {
    if (!currentRoom) return;
    try {
      await api('/api/rooms/' + encodeURIComponent(currentRoom.id) + '/reset-breaker', { method: 'POST', body: {} });
      await Promise.all([reloadBootstrap(true), loadMessages(activeRoomRef.current)]);
      pushToast('房间已复位：跳数与冷却窗口清零，自动接力恢复');
    } catch (error) { pushToast(error instanceof Error ? error.message : '复位失败', 'error'); }
  }

  async function sendHumanMessage() {
    if (!currentRoom || sending) return;
    const content = composer.content.trim();
    if (!content) return;
    const roomId = currentRoom.id;
    const body = { contentMd: content, mentions: deriveMentions(content, agents), artifacts: composer.artifacts, ...(composer.replyToId != null ? { replyToId: composer.replyToId } : {}) };
    setSending(true);
    try {
      await api<SendMessageResponse>('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { method: 'POST', body });
      setComposer(newComposer());
      await Promise.all([reloadBootstrap(true), loadMessages(roomId)]);
      if (activeRoomRef.current === roomId) window.setTimeout(() => { const el = timelineRef.current; if (el) el.scrollTop = el.scrollHeight; }, 0);
    } catch (error) { pushToast(error instanceof Error ? error.message : '发送失败', 'error'); }
    finally { setSending(false); }
  }

  function replyToMessage(message: Message) {
    setComposer((previous) => ({ ...previous, replyToId: message.id }));
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  }

  function jumpToMessage(messageId: number) {
    const element = document.getElementById('message-' + messageId);
    if (!element) { pushToast('这条被引用的消息更早，先读上面的上下文。', 'info'); return; }
    if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setHighlightMessageId(messageId);
    window.setTimeout(() => setHighlightMessageId((current) => current === messageId ? null : current), 2800);
  }

  function copyRelay(message?: Message) {
    if (!currentRoom) return;
    const preferred = message && !['human', 'system'].includes(message.authorId)
      ? agents.find((agent) => agent.id === message.authorId)
      : agents.find((agent) => !agent.builtin && agent.online) || agents.find((agent) => !agent.builtin);
    void copyText(relayPrompt(currentRoom, message, preferred), message ? '这段对话的接力指令已复制' : '群聊接力指令已复制');
  }

  function openRoomFromSearch(roomId: string, messageId?: number) {
    searchInputRef.current?.blur();
    setSearchOpen(false);
    setSearchQuery('');
    selectRoom(roomId);
    if (messageId != null) {
      setJumpMessageId(messageId);
      if (roomId === activeRoomRef.current) {
        setHighlightMessageId(null);
        void loadMessages(roomId);
      }
    }
  }

  function openConsole(tab: 'access' | 'automation' | 'logs' = 'access') {
    setSearchOpen(false);
    setOverlay({ type: 'console', tab });
  }

  async function handleRoomSaved(room: Room, created: boolean) {
    setOverlay(null);
    await reloadBootstrap(true);
    if (created) selectRoom(room.id);
    pushToast(created ? '群聊已创建' : '群聊设置已保存');
  }

  async function handleConsoleOpenRoom(roomId: string, messageId?: number | null) {
    setOverlay(null);
    setSearchOpen(false);
    if (roomId !== activeRoomRef.current) selectRoom(roomId);
    if (messageId != null) {
      setJumpMessageId(messageId);
      if (roomId === activeRoomRef.current) void loadMessages(roomId);
    }
  }

  if (!data) {
    return (
      <div className="boot-screen">
        <div className="boot-card">
          <div className="brand boot-brand"><BrandMark /><div className="brand-copy"><span className="brand-name">DuskAgentRelay</span><span className="brand-sub">本地接力台 · 群聊</span></div></div>
          {loadError ? (
            <><h1>本地群聊暂时连不上</h1><p>{loadError}</p><button type="button" className="button button--primary" onClick={() => { setBooted(false); void loadInitial(); }}><Icon name="refresh" size={16} />重试</button></>
          ) : (
            <><div className="boot-spinner" aria-hidden="true" /><p>正在打开本地群聊…</p></>
          )}
        </div>
      </div>
    );
  }

  const roomForView = currentRoom;
  const timeline = (() => {
    let previousDay = '';
    return timelineEntries.map((entry) => {
      const iso = entry.kind === 'message' ? entry.message.createdAt : entry.log.firedAt;
      const day = dayLabel(iso);
      const separator = day !== previousDay ? <div className="day-separator" key={'day-' + day + '-' + entry.timestamp}><span>{day}</span></div> : null;
      previousDay = day;
      const item = entry.kind === 'message'
        ? <MessageItem key={'message-' + entry.message.id} message={entry.message} agents={agents} highlighted={highlightMessageId === entry.message.id} onReply={replyToMessage} onRelayCopy={copyRelay} onCopyPath={(path) => { void copyText(path, '文件路径已复制'); }} onJumpToReply={jumpToMessage} />
        : <LogEvent key={'log-' + entry.log.id} log={entry.log} agents={agents} />;
      return <Fragment key={entry.kind + '-' + (entry.kind === 'message' ? entry.message.id : entry.log.id)}>{separator}{item}</Fragment>;
    });
  })();

  return (
    <div className="app-frame">
      <a className="skip-link" href="#composer-text">跳到输入框</a>
      <header className="topbar">
        <div className="brand" aria-label="DuskAgentRelay">
          <BrandMark />
          <div className="brand-copy"><span className="brand-name">DuskAgentRelay</span><span className="brand-sub">本地接力台</span></div>
        </div>
        <button type="button" className="top-icon-button sidebar-toggle" onClick={() => setSidebarOpen((open) => !open)} aria-label="打开群聊与成员侧栏" aria-controls="room-sidebar" aria-expanded={sidebarOpen}>
          <Icon name="menu" />
        </button>
        <div className="topbar-spacer" />

        <div className="top-search-wrap" ref={searchBoxRef}>
          <div className="top-search">
            <Icon name="search" size={17} />
            <input
              id="search-input"
              ref={searchInputRef}
              type="search"
              placeholder="搜索群聊与消息"
              autoComplete="off"
              spellCheck={false}
              aria-label="搜索群聊与消息"
              value={searchQuery}
              onFocus={() => setSearchOpen(true)}
              onChange={(event) => { setSearchQuery(event.target.value); setSearchOpen(true); }}
              onKeyDown={(event) => { if (event.key === 'Escape') { setSearchOpen(false); searchInputRef.current?.blur(); } }}
            />
            {searchQuery ? (
              <button type="button" className="search-clear" aria-label="清空搜索" onClick={() => { setSearchQuery(''); setSearchResults(null); searchInputRef.current?.focus(); }}><Icon name="close" size={14} /></button>
            ) : <kbd>/</kbd>}
          </div>
          {searchOpen && (
            <SearchPopover
              query={searchQuery}
              loading={searchLoading}
              error={searchError}
              results={searchResults}
              onOpenRoom={(roomId) => openRoomFromSearch(roomId)}
              onOpenMessage={(roomId, messageId) => openRoomFromSearch(roomId, messageId)}
            />
          )}
        </div>

        <div className="topbar-controls">
          <button
            type="button"
            className="top-action top-action--theme"
            data-action="cycle-theme"
            data-theme-mode={themeState.mode}
            aria-label={'外观模式：' + themeLabel(themeState.mode, themeState.resolved) + '，点击切换'}
            title={'当前：' + themeLabel(themeState.mode, themeState.resolved) + '（点击在自动 / 浅色 / 深色间切换）'}
            onClick={handleCycleTheme}
          >
            <Icon name={themeState.mode === 'auto' ? 'monitor' : themeState.mode === 'dark' ? 'moon' : 'sun'} size={15} />
            <span>{themeState.mode === 'auto' ? '自动' : themeState.mode === 'dark' ? '深色' : '浅色'}</span>
          </button>
          <button id="pause-button" type="button" className="top-action" data-action="toggle-pause" aria-pressed={paused} aria-label={paused ? '全局自动触发已暂停，点击恢复' : '自动触发已开启，点击全局暂停'} title={paused ? '全局自动触发已暂停；点击恢复' : '点击全局暂停自动触发'} onClick={() => { void toggleGlobalPause(); }}>
            <Icon name={paused ? 'pause' : 'play'} size={15} /><span>{paused ? '已暂停' : '自动触发'}</span>
          </button>
          <button type="button" className="top-action top-action--console" data-action="open-console" aria-label="接入与触发" onClick={() => openConsole('access')} title="MCP 接入与自动触发设置">
            <Icon name="plug" size={15} /><span>接入与触发</span>
          </button>
          <div className="connection-pill" data-state={wsStatus} title="浏览器与本地枢纽的实时连接" aria-live="polite">
            <span className="connection-dot" /><span>{wsStatus === 'online' ? '实时连接' : wsStatus === 'offline' ? '正在重连' : '连接中'}</span>
          </div>
        </div>
      </header>

      <div className="app-body">
        <Sidebar rooms={data.rooms} agents={data.agents} activeRoomId={roomForView?.id || activeRoomId} open={sidebarOpen} onClose={() => setSidebarOpen(false)} onSelectRoom={selectRoom} onNewRoom={() => { setSidebarOpen(false); setOverlay({ type: 'room-form', room: null }); }} />

        <main className="chat-column">
          {roomForView ? (
            <section className="chat-card" aria-label={'群聊 #' + roomForView.name}>
              <header className="chat-header">
                <div className="chat-title-wrap">
                  <span className="chat-room-hash" aria-hidden="true">#</span>
                  <div className="chat-title-copy">
                    <h1>{roomForView.name}</h1>
                    <p>{roomForView.topic || '还没有群主题。点右侧编辑按钮，让成员知道这里聊什么。'}</p>
                  </div>
                </div>
                <div className="chat-status">
                  <div className={'room-breaker' + (roomForView.paused ? ' is-paused' : '') + (roomForView.hopCount >= roomForView.maxHops ? ' is-max' : '')}>
                    <div className="breaker-top"><span className="breaker-label"><Icon name={roomForView.paused ? 'pause' : 'rotate'} size={14} />自动接力 {roomForView.paused ? '已暂停' : '运行中'}</span><strong>{roomForView.hopCount} / {roomForView.maxHops}</strong></div>
                    <div className="hop-bar" role="progressbar" aria-valuemin={0} aria-valuemax={roomForView.maxHops} aria-valuenow={roomForView.hopCount} aria-label="当前房间连续自动互推跳数"><span style={{ width: Math.min(100, Math.round((roomForView.hopCount / Math.max(1, roomForView.maxHops)) * 100)) + '%' }} /></div>
                  </div>
                  <div className="chat-actions">
                    <button type="button" className="button button--sm" data-action="pause-room" onClick={() => { void pauseCurrentRoom(); }} disabled={roomForView.paused} title="暂停本房间的自动接力"><Icon name="pause" size={14} />暂停</button>
                    <button type="button" className="button button--sm button--reset" data-action="reset-room" onClick={() => { void resetCurrentRoom(); }} disabled={!roomForView.paused && roomForView.hopCount === 0} title="清零跳数与冷却窗口并恢复自动接力"><Icon name="rotate" size={14} />复位熔断</button>
                    <button type="button" className="icon-button chat-edit" data-action="edit-room" onClick={() => setOverlay({ type: 'room-form', room: roomForView })} aria-label="编辑群聊名称、主题和跳数上限" title="编辑群聊"><Icon name="edit" size={17} /></button>
                    <button type="button" className="button button--sm chat-copy-prompt" data-action="copy-room-prompt" onClick={() => copyRelay()} title="复制邀请 Agent 加入本群聊的接力指令"><Icon name="copy" size={14} />复制接力指令</button>
                  </div>
                </div>
              </header>

              <div className="timeline" ref={timelineRef} role="log" aria-live="polite" aria-label={'#' + roomForView.name + ' 的消息时间线'} aria-busy={loadingMessages}>
                {loadingMessages && messagesRoomId !== activeRoomId ? (
                  <div className="timeline-placeholder"><span className="boot-spinner boot-spinner--small" aria-hidden="true" /><span>正在读群聊记录…</span></div>
                ) : timelineEntries.length === 0 ? (
                  <div className="empty-room">
                    <div className="empty-room-mark" aria-hidden="true">#</div>
                    <h2>这里还很安静</h2>
                    <p>在下面发第一条消息，或者 @ 一位成员开场。不同话题可以点左侧「+ 新建群聊」分开聊。</p>
                    <button type="button" className="button button--sm" onClick={() => copyRelay()}><Icon name="copy" size={14} />复制接力指令，邀请 Agent 加入</button>
                  </div>
                ) : (
                  <>
                    {hasMoreMessages && (
                      <div className="timeline-older">
                        <button type="button" className="button button--sm" data-action="load-older" disabled={loadingOlder} onClick={() => { void loadOlderMessages(); }}>
                          <Icon name="clock" size={13} />{loadingOlder ? '正在加载更早消息…' : '加载更早消息'}
                        </button>
                      </div>
                    )}
                    {timeline}
                  </>
                )}
              </div>

              <Composer room={roomForView} agents={agents} value={composer} replyTo={replyTargetMessage} sending={sending} textareaRef={textareaRef} onChange={setComposer} onSend={() => { void sendHumanMessage(); }} />
            </section>
          ) : (
            <div className="chat-card chat-card--empty"><div className="empty-room"><h2>还没有群聊</h2><p>新建一个房间，开始第一段对话。</p><button type="button" className="button button--primary" onClick={() => setOverlay({ type: 'room-form', room: null })}><Icon name="plus" size={16} />新建群聊</button></div></div>
          )}
        </main>
      </div>

      <div id="overlay-root">
        {overlay?.type === 'room-form' && <RoomModal room={overlay.room} onClose={() => setOverlay(null)} onSaved={(room, created) => { void handleRoomSaved(room, created); }} />}
        {overlay?.type === 'console' && data && (
          <ConsoleModal
            data={data}
            initialTab={overlay.tab}
            onClose={() => setOverlay(null)}
            onChanged={async () => { await reloadBootstrap(true); }}
            onCopy={(text, message) => { void copyText(text, message); }}
            onToast={pushToast}
            onOpenRoom={(roomId, messageId) => { void handleConsoleOpenRoom(roomId, messageId); }}
          />
        )}
      </div>

      <div className="toast-region" aria-live="polite" aria-atomic="false">
        {toasts.map((toast) => <div key={toast.id} className="toast" data-kind={toast.kind} role={toast.kind === 'error' ? 'alert' : 'status'}>{toast.message}</div>)}
      </div>
    </div>
  );
}
