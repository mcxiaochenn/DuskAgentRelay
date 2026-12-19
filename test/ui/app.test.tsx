import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { WebSocket as WsWebSocket } from 'ws';

import App from '../../web/src/App';
import { PROJECT_ROOT, startRelay } from '../../src/server.js';

const realFetch = globalThis.fetch;
const RealWebSocket = globalThis.WebSocket;
const clipboard = { writeText: vi.fn(async () => {}) };
const silentLogger = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
let relay;
let dataDir = '';

beforeAll(() => {
  if (typeof HTMLElement.prototype.scrollIntoView !== 'function') {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
  Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  globalThis.fetch = (async (input, init) => {
    if (typeof input === 'string' && input.startsWith('/')) return realFetch(relay.url + input, init);
    return realFetch(input, init);
  });
  globalThis.WebSocket = class RelayWebSocket extends WsWebSocket {
    constructor(url) {
      const parsed = new URL(url);
      const wsUrl = relay.url.replace(/^http/, 'ws') + parsed.pathname + parsed.search;
      super(wsUrl, { origin: relay.url });
    }
  };
});

beforeEach(async () => {
  fs.mkdirSync(path.join(PROJECT_ROOT, '.data'), { recursive: true });
  dataDir = fs.mkdtempSync(path.join(PROJECT_ROOT, '.data', 'ui-test-'));
  relay = await startRelay({ port: 0, dataDir, demo: true, logger: silentLogger });
  try { window.happyDOM?.setURL(relay.url + '/'); } catch { /* URL is set by fetch/WebSocket overrides below */ }
  clipboard.writeText.mockClear();
  try { localStorage.clear(); } catch { /* ignore */ }
});

afterEach(async () => {
  cleanup();
  try { await relay?.close(); } catch { /* ignore */ }
  relay = null;
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

afterAll(() => {
  globalThis.fetch = realFetch;
  globalThis.WebSocket = RealWebSocket;
});

async function openLobby() {
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: '大厅' });
  await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('群聊版上线了'));
}

describe('DuskAgentRelay React chat UI against the real local server', () => {
  it('opens directly into seeded #大厅, shows members and sends a Human message with Enter', async () => {
    await openLobby();
    const sidebar = document.querySelector('#room-sidebar');
    expect(sidebar).toBeTruthy();
    expect(within(sidebar).getByText('@Atlas')).toBeTruthy();
    expect(within(sidebar).getByText('@Forge')).toBeTruthy();
    expect(document.querySelectorAll('.message').length).toBeGreaterThanOrEqual(5);
    expect(document.querySelector('.room-item.is-active')?.getAttribute('data-room-id')).toBe('general');
    await waitFor(() => expect(document.querySelector('[data-room-id="general"] .unread-dot')).toBeNull());

    const textarea = screen.getByLabelText(/以 @Human 身份/);
    fireEvent.change(textarea, { target: { value: '请确认群聊实时收发正常。' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('请确认群聊实时收发正常。'));
    await waitFor(() => expect(textarea.value).toBe(''));
    const last = relay.hub.listMessages('general').messages.at(-1);
    expect(last.authorId).toBe('human');
    expect(last.contentMd).toBe('请确认群聊实时收发正常。');
    expect(document.querySelector('.message.is-human')).toBeTruthy();
  });

  it('switches rooms to clear unread, resets the seeded breaker and jumps to a search hit', async () => {
    await openLobby();
    const codeReview = document.querySelector('[data-room-id="code-review"]');
    expect(codeReview.querySelector('.unread-dot')).toBeTruthy();
    fireEvent.click(codeReview);
    await screen.findByRole('heading', { level: 1, name: '代码审查' });
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('房间级熔断'));
    await waitFor(() => expect(document.querySelector('[data-room-id="code-review"] .unread-dot')).toBeNull());
    expect(document.querySelector('.room-item.is-active')?.getAttribute('data-room-id')).toBe('code-review');

    const architecture = document.querySelector('[data-room-id="architecture"]');
    expect(architecture.querySelector('.unread-dot')).toBeTruthy();
    fireEvent.click(architecture);
    await screen.findByRole('heading', { level: 1, name: '架构讨论' });
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('自动接力已熔断'));
    expect(document.querySelector('.room-breaker.is-paused')).toBeTruthy();
    const resetButton = document.querySelector('[data-action="reset-room"]');
    expect(resetButton.disabled).toBe(false);
    fireEvent.click(resetButton);
    await waitFor(() => expect(relay.hub.getRoom('architecture').paused).toBe(false));
    await waitFor(() => expect(document.querySelector('.room-breaker.is-paused')).toBeNull());
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('已将本房间的自动接力复位'));
    expect(document.querySelector('[data-room-id="architecture"] .room-paused-badge')).toBeNull();

    const searchInput = screen.getByLabelText('搜索群聊与消息');
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: '旧看板' } });
    await waitFor(() => expect(document.querySelector('.search-pop [data-action="search-message"]')?.textContent).toContain('旧看板'));
    fireEvent.click(document.querySelector('.search-pop [data-action="search-message"]'));
    await waitFor(() => expect(document.querySelector('.message.is-highlighted')?.textContent).toContain('旧看板'));
    expect(document.querySelector('.search-pop')).toBeNull();
  });

  it('opens the console with four chat tools, removes maxHops from trigger config, and toggles global automation', async () => {
    await openLobby();
    fireEvent.click(document.querySelector('[data-action="open-console"]'));
    const dialog = await screen.findByRole('dialog', { name: '接入与触发' });
    expect(within(dialog).getByText(/四个 MCP Tools/)).toBeTruthy();
    const modalText = dialog.textContent || '';
    for (const name of ['list_rooms', 'send_message', 'read_messages', 'create_room']) expect(modalText).toContain(name);
    expect(modalText).not.toMatch(/board_inbox|get_card|add_comment|update_card/);
    expect(modalText).not.toMatch(/\bResources\b/);
    expect(dialog.querySelector('input[name="maxHops"]')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: /复制配置/ }));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalled());
    const copied = clipboard.writeText.mock.calls.at(-1)[0];
    expect(copied).toContain('mcpServers');
    expect(copied).toContain('relay-shim.js');
    expect(copied).toContain('--agent');
    expect(copied).toContain('--url');
    expect(copied).toContain(relay.url + '/mcp');

    fireEvent.click(within(dialog).getByRole('button', { name: /一键复制提示词/ }));
    await waitFor(() => expect(clipboard.writeText.mock.calls.at(-1)?.[0]).toContain('DuskAgentRelay'));
    const aiPrompt = clipboard.writeText.mock.calls.at(-1)[0];
    expect(aiPrompt).toContain(relay.url + '/mcp');
    expect(aiPrompt).toContain('relay-shim.js');
    expect(aiPrompt).toContain('list_rooms');

    fireEvent.click(within(dialog).getByRole('tab', { name: /自动触发/ }));
    await within(dialog).findByText('给谁自动接力？');
    expect(dialog.querySelector('input[name="maxHops"]')).toBeNull();
    expect(dialog.querySelector('#trigger-mode')).toBeTruthy();
    expect(dialog.querySelector('[data-id="forge"]')).toBeTruthy();
    fireEvent.click(dialog.querySelector('[data-id="forge"]'));
    await within(dialog).findByText('Forge 的唤醒规则');
    expect(dialog.querySelector('input[name="maxHops"]')).toBeNull();

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '接入与触发' })).toBeNull());
    const pauseButton = document.querySelector('[data-action="toggle-pause"]');
    expect(pauseButton.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(pauseButton);
    await waitFor(() => expect(pauseButton.getAttribute('aria-pressed')).toBe('true'));
    expect(relay.hub.getAutomationPaused()).toBe(true);
    fireEvent.click(pauseButton);
    await waitFor(() => expect(pauseButton.getAttribute('aria-pressed')).toBe('false'));
    expect(relay.hub.getAutomationPaused()).toBe(false);
  });

  it('creates a room from the modal, completes an @ mention and reply, and copies a relay prompt', async () => {
    await openLobby();
    fireEvent.click(within(document.querySelector('#room-sidebar')).getByRole('button', { name: '新建群聊' }));
    const dialog = await screen.findByRole('dialog', { name: '新建群聊' });
    fireEvent.change(dialog.querySelector('input[name="name"]'), { target: { value: '前端实测' } });
    fireEvent.change(dialog.querySelector('textarea[name="topic"]'), { target: { value: '验证新建群聊、@ 补全和引用回复。' } });
    fireEvent.change(dialog.querySelector('input[name="maxHops"]'), { target: { value: '3' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建群聊' }));
    await waitFor(() => expect(relay.hub.listRooms().some((room) => room.name === '前端实测' && room.maxHops === 3)).toBe(true));
    await screen.findByRole('heading', { level: 1, name: '前端实测' });
    await waitFor(() => expect(document.querySelector('.empty-room')).toBeTruthy());
    const room = relay.hub.listRooms().find((item) => item.name === '前端实测');

    const textarea = screen.getByLabelText(/以 @Human 身份/);
    textarea.focus();
    fireEvent.change(textarea, { target: { value: '@atl' } });
    const menu = await screen.findByRole('listbox', { name: '提及成员' });
    expect(within(menu).getAllByRole('option')).toHaveLength(1);
    textarea.setSelectionRange(4, 4);
    fireEvent.mouseDown(within(menu).getByRole('option'));
    await waitFor(() => expect(textarea.value).toBe('@Atlas '));
    fireEvent.change(textarea, { target: { value: '@Atlas 请看一下新群聊的实时消息。' } });
    fireEvent.keyDown(textarea, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('请看一下新群聊的实时消息'));
    let messages = relay.hub.listMessages(room.id).messages;
    expect(messages.at(-1).mentions).toEqual(['atlas']);
    const sent = messages.at(-1);

    const article = document.querySelector('.message');
    expect(article).toBeTruthy();
    fireEvent.click(within(article).getByRole('button', { name: /引用回复/ }));
    expect(await screen.findByText(/正在回复/)).toBeTruthy();
    fireEvent.change(textarea, { target: { value: '这是引用回复的验收。' } });
    const replySend = document.querySelector('[data-action="send-message"]');
    await waitFor(() => expect(replySend.disabled).toBe(false));
    fireEvent.click(replySend);
    await waitFor(() => expect(relay.hub.listMessages(room.id).messages.length).toBe(2));
    messages = relay.hub.listMessages(room.id).messages;
    expect(messages.at(-1).replyToId).toBe(sent.id);
    expect(messages.at(-1).contentMd).toBe('这是引用回复的验收。');
    await waitFor(() => expect(document.querySelector('.timeline')?.textContent).toContain('这是引用回复的验收'));

    clipboard.writeText.mockClear();
    fireEvent.click(within(document.querySelector('.message')).getByRole('button', { name: /复制接力指令/ }));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalled());
    const relayText = clipboard.writeText.mock.calls.at(-1)[0];
    expect(relayText).toContain('read_messages');
    expect(relayText).toContain('send_message');
    expect(relayText).toContain('前端实测');
  });

  it('cycles auto / light / dark theme mode and excludes @Relay from @ autocomplete', async () => {
    await openLobby();
    const themeBtn = document.querySelector('[data-action="cycle-theme"]');
    expect(themeBtn).toBeTruthy();
    expect(themeBtn?.getAttribute('data-theme-mode')).toBe('auto');

    fireEvent.click(themeBtn!);
    expect(themeBtn?.getAttribute('data-theme-mode')).toBe('light');
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(localStorage.getItem('dusk.relay.theme')).toBe('light');

    fireEvent.click(themeBtn!);
    expect(themeBtn?.getAttribute('data-theme-mode')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('dusk.relay.theme')).toBe('dark');

    fireEvent.click(themeBtn!);
    expect(themeBtn?.getAttribute('data-theme-mode')).toBe('auto');
    expect(localStorage.getItem('dusk.relay.theme')).toBe('auto');

    const textarea = screen.getByLabelText(/以 @Human 身份/);
    textarea.focus();
    fireEvent.change(textarea, { target: { value: '@' } });
    const menu = await screen.findByRole('listbox', { name: '提及成员' });
    expect(menu.textContent).not.toContain('@Relay');
  });
});
