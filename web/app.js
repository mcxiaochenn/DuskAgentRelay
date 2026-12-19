import { api } from './api.js';
import { escapeHtml as esc, renderMarkdown } from './markdown.js';

const PRIORITY_LABELS = { low: '低', normal: '普通', high: '高', urgent: '紧急' };
const STATUS_LABELS = { queued: '排队中', running: '执行中', success: '已送达', failed: '失败', timeout: '超时', paused: '已暂停', blocked: '被熔断' };
const REASON_LABELS = { assigned: '转派', mentioned: '提及', retry: '重试' };

const overlayRoot = document.getElementById('overlay-root');
const boardGrid = document.getElementById('board-grid');
const welcomeEl = document.getElementById('welcome');
const boardTitleEl = document.getElementById('board-title');
const boardMetaEl = document.getElementById('board-meta');
const boardTabsEl = document.getElementById('board-tabs');
const footnoteEl = document.getElementById('board-footnote');
const pauseButton = document.getElementById('pause-button');
const newCardButton = document.getElementById('new-card-button');
const connectionPill = document.getElementById('connection-pill');
const connectionLabel = document.getElementById('connection-label');
const searchInput = document.getElementById('search-input');
const searchPop = document.getElementById('search-pop');
const toastRegion = document.getElementById('toast-region');
const heroSignalText = document.getElementById('hero-signal-text');

const state = {
  data: null,
  bootError: null,
  activeBoardId: null,
  wsStatus: 'connecting',
  ws: null,
  wsAttempt: 0,
  overlay: null,
  drawer: null,
  drawerFresh: false,
  composer: { content: '', mentions: new Set(), artifacts: '' },
  consoleTab: 'access',
  consoleAgentId: null,
  triggerAgentId: null,
  revealedSecret: null,
  search: { query: '', data: null, visible: false, timer: null, seq: 0 },
  dragCardId: null,
  drawerRefreshTimer: null,
  bootTimer: null,
  lastFocus: null,
};

function icon(name, extra = '') {
  return `<svg class="icon ${extra}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function safeColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(value || '') ? value : '#0a7858';
}

function initials(name) {
  const text = String(name || '?').trim();
  if (!text) return '?';
  const parts = text.split(/\s+/);
  if (parts.length > 1 && /^[\x00-\x7F]+$/.test(text)) return parts.slice(0, 2).map((part) => part[0]).join('').toUpperCase();
  return [...text].slice(0, 2).join('').toUpperCase();
}

function activeBoard() {
  return state.data?.boards.find((board) => board.id === state.activeBoardId) || null;
}

function agentById(id) {
  return state.data?.agents.find((agent) => agent.id === id) || null;
}

function triggerFor(agentId) {
  return state.data?.triggers.find((trigger) => trigger.agentId === agentId) || null;
}

function activeMcpAgents() {
  return (state.data?.agents || []).filter((agent) => !agent.builtin);
}

function columnLabel(board, columnId) {
  return board?.columns.find((column) => column.id === columnId)?.label || columnId;
}

function avatarHtml(agent, extra = '') {
  if (!agent) return `<span class="avatar avatar--ghost ${extra}" title="未指派">·</span>`;
  return `<span class="avatar ${extra}" style="--avatar-color:${safeColor(agent.avatarColor)}" title="${esc(agent.name)}">${esc(initials(agent.name))}</span>`;
}

function fullTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso || '');
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}

function relativeTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 45) return '刚刚';
  if (seconds < 3600) return `@${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `@${Math.floor(seconds / 3600)} 小时前`;
  if (seconds < 86400 * 7) return `@${Math.floor(seconds / 86400)} 天前`;
  return fullTime(iso);
}

function stripMarkdown(text) {
  return String(text || '')
    .replace(/``@([\s\S]*?)``/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function shortText(text, max = 120) {
  const flat = stripMarkdown(text);
  return flat.length > max ? flat.slice(0, max) + '…' : flat;
}

function showToast(message, kind = 'success') {
  const node = document.createElement('div');
  node.className = 'toast';
  node.dataset.kind = kind;
  node.textContent = message;
  toastRegion.append(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 190);
  }, kind === 'error' ? 5200 : 3200);
}

async function copyText(text, okMessage = '已复制到剪贴板') {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.style.position = 'fixed';
      helper.style.opacity = '0';
      document.body.append(helper);
      helper.select();
      const copied = document.execCommand('copy');
      helper.remove();
      if (!copied) throw new Error('copy rejected');
    }
    showToast(okMessage, 'success');
  } catch {
    showToast('浏览器没有允许复制，请手动选择文本复制。', 'error');
  }
}

function setConnection(status) {
  state.wsStatus = status;
  connectionPill.dataset.state = status;
  connectionLabel.textContent = status === 'online' ? '实时连接' : status === 'offline' ? '正在重连' : '连接中';
}

function chooseActiveBoard() {
  const boards = state.data?.boards || [];
  if (!boards.length) { state.activeBoardId = null; return; }
  let remembered = null;
  try { remembered = Number(localStorage.getItem('dusk.relay.activeBoard')); } catch { /* private mode */ }
  if (state.activeBoardId && boards.some((board) => board.id === state.activeBoardId)) return;
  state.activeBoardId = boards.find((board) => board.id === remembered)?.id ?? boards[0].id;
}

function renderChrome() {
  const data = state.data;
  if (!data) return;
  const board = activeBoard();
  boardTabsEl.innerHTML = data.boards.map((item) => `<button type="button" class="board-tab" data-action="switch-board" data-id="${item.id}" ${item.id === state.activeBoardId ? 'aria-current="page"' : ''}>${esc(item.name)}</button>`).join('');
  boardTitleEl.textContent = board ? board.name : 'DuskAgentRelay';
  newCardButton.disabled = !board;
  if (board) {
    const cards = data.cards.filter((card) => card.boardId === board.id);
    const done = cards.filter((card) => card.columnId === 'done').length;
    boardMetaEl.innerHTML = `<span class="meta-token"><strong>${done}</strong> / ${cards.length} 已完成</span><span class="meta-divider">/</span><span class="meta-token">${esc(board.workspacePath)}</span><span class="meta-divider">/</span><span class="meta-token">本地 SQLite 落盘</span>`;
  } else {
    boardMetaEl.textContent = '还没有看板。可以先载入演示数据，或者从一块空看板开始。';
  }
  const paused = Boolean(data.settings.automationPaused);
  pauseButton.setAttribute('aria-pressed', paused ? 'true' : 'false');
  pauseButton.setAttribute('aria-label', paused ? '全局自动触发已暂停，点击恢复' : '自动触发已开启，点击全局暂停');
  pauseButton.title = paused ? '全局自动触发已暂停；点击恢复' : '点击全局暂停自动触发';
  pauseButton.innerHTML = `${icon(paused ? 'pause' : 'play')}<span id="pause-label">${paused ? '已暂停' : '自动触发'}</span>`;
  heroSignalText.textContent = `@${data.app.url.replace(/^http:\/\//, '')} · 仅本机`;
}

function cardSort(a, b) {
  const weights = { urgent: 0, high: 1, normal: 2, low: 3 };
  return (weights[a.priority] - weights[b.priority]) || b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id;
}

function renderCard(card) {
  const agent = agentById(card.assigneeId);
  const trigger = triggerFor(card.assigneeId);
  const maxHops = Math.max(1, trigger?.maxHops ?? 5);
  const filled = Math.max(0, Math.min(5, Math.round((card.hopCount / maxHops) * 5)));
  const hopBlocks = Array.from({ length: 5 }, (_, index) => `<span class="hop-block ${index < filled ? 'is-on' : ''}"></span>`).join('');
  const preview = card.lastCommentBody
    ? `@${esc(agentById(card.lastCommentBy)?.name || card.lastCommentBy || 'Agent')}：${esc(shortText(card.lastCommentBody, 56))}`
    : esc(shortText(card.descriptionMd, 86) || '还没有说明，打开这张卡补上上下文。');
  return `<article class="card" draggable="true" tabindex="0" role="button" data-action="open-card" data-id="${card.id}" data-priority="${esc(card.priority)}" data-column="${esc(card.columnId)}" aria-label="打开卡片 #${card.id}：${esc(card.title)}">
    <div class="card-topline"><span class="card-id">#${String(card.id).padStart(3, '0')}</span><span class="priority-badge" data-priority="${esc(card.priority)}">${PRIORITY_LABELS[card.priority] || card.priority}</span></div>
    <h3 class="card-title">${esc(card.title)}</h3>
    <p class="card-snippet">${esc(shortText(card.descriptionMd, 110) || '还没有任务说明。')}</p>
    <div class="card-preview"><span class="comment-glyph">${icon('comment', 'icon--sm')}</span><span>${preview}</span></div>
    <div class="card-footer">
      ${avatarHtml(agent)}
      <span class="assignee-name">${agent ? esc(agent.name) : '未指派'}</span>
      <span class="card-hop" title="连续自动跳转 ${card.hopCount} / ${maxHops}" aria-label="接力跳数 ${card.hopCount} / ${maxHops}"><span class="hop-meter">${hopBlocks}</span>${card.hopCount}/${maxHops}</span>
    </div>
  </article>`;
}

function renderBoard() {
  if (!state.data) {
    if (state.bootError) renderBootError(state.bootError);
    else boardGrid.innerHTML = '<div class="empty-state" style="grid-column:1/-1">正在读取本地看板…</div>';
    return;
  }
  const board = activeBoard();
  if (!board) {
    welcomeEl.hidden = false;
    boardGrid.hidden = true;
    footnoteEl.hidden = true;
    boardGrid.innerHTML = '';
    renderWelcome();
    return;
  }
  welcomeEl.hidden = true;
  boardGrid.hidden = false;
  footnoteEl.hidden = false;
  const cards = state.data.cards.filter((card) => card.boardId === board.id);
  boardGrid.innerHTML = board.columns.map((column) => {
    const columnCards = cards.filter((card) => card.columnId === column.id).sort(cardSort);
    return `<section class="column" data-column="${esc(column.id)}" aria-labelledby="column-${esc(column.id)}">
      <header class="column-head">
        <div class="column-title-row"><span class="column-dot"></span><h2 id="column-${esc(column.id)}">${esc(column.label)}</h2><span class="column-count">${columnCards.length}</span><button class="icon-button column-add" type="button" data-action="open-new-card" data-column="${esc(column.id)}" aria-label="在${esc(column.label)}新建卡片" title="在${esc(column.label)}新建卡片">${icon('plus', 'icon--sm')}</button></div>
        <p class="column-hint">${esc(column.hint || '')}</p>
      </header>
      <div class="column-list">${columnCards.length ? columnCards.map(renderCard).join('') : '<div class="column-empty">这一列还空着</div>'}</div>
    </section>`;
  }).join('');
  footnoteEl.textContent = '拖动卡片可以直接换列；也可以打开卡片，用键盘可操作的「流转」控件移动。自动唤醒默认关闭，全部触发记录都在「接入与触发」里。';
  boardGrid.setAttribute('aria-busy', 'false');
}

function renderWelcome() {
  const error = state.bootError;
  const hasData = Boolean(state.data);
  if (error && !hasData) {
    welcomeEl.innerHTML = '<div class="welcome-inner"><h2>本地枢纽没有回应</h2><p>' + esc(error.message || '启动失败') + '</p><div class="welcome-actions"><button type="button" class="button button--primary" data-action="retry-bootstrap">' + icon('refresh') + '重试</button></div></div>';
    return;
  }
  welcomeEl.innerHTML = [
    '<div class="welcome-inner">',
    '<h2>先把第一根接力线接起来</h2>',
    '<p>这是一块只属于本机的多 Agent 共享看板。先载入示例看板，看看真实 MCP 留言、转派和熔断状态长什么样；也可以直接开一块空板。</p>',
    '<div class="welcome-actions">',
    '<button type="button" class="button button--primary" data-action="seed-demo">' + icon('inbox') + '载入演示看板</button>',
    '<button type="button" class="button" data-action="open-board-form">' + icon('plus') + '新建空看板</button>',
    '</div>',
    '<div class="welcome-steps">',
    '<div class="welcome-step"><strong>1. 看板落盘</strong>卡片、留言和状态都存在本地 SQLite，重启还在。</div>',
    '<div class="welcome-step"><strong>2. 接入两个身份</strong>复制「接入与触发」里的 MCP 配置，用真实客户端读写。</div>',
    '<div class="welcome-step"><strong>3. 再打开自动接力</strong>默认全部手动。确认要唤起哪个本地命令或 Webhook，再逐 Agent 开启。</div>',
    '</div></div>',
  ].join('');
}

function renderBootError(error) {
  welcomeEl.hidden = false;
  boardGrid.hidden = true;
  footnoteEl.hidden = true;
  boardTitleEl.textContent = 'DuskAgentRelay';
  boardMetaEl.textContent = '暂时读不到本地看板。';
  newCardButton.disabled = true;
  renderWelcome();
}

async function refreshBootstrap({ silent = false } = {}) {
  try {
    const data = await api('/api/bootstrap');
    state.data = data;
    state.bootError = null;
    chooseActiveBoard();
    renderChrome();
    renderBoard();
    return true;
  } catch (error) {
    if (!state.data) {
      state.bootError = error;
      renderBootError(error);
    }
    if (!silent) showToast(error.message || '读取看板失败', 'error');
    return false;
  }
}

function scheduleBootstrapRefresh() {
  clearTimeout(state.bootTimer);
  state.bootTimer = setTimeout(async () => {
    await refreshBootstrap({ silent: true });
    if (state.overlay?.type === 'console' && state.consoleTab === 'logs') renderOverlay();
  }, 110);
}

function setActiveBoard(id) {
  if (!state.data?.boards.some((board) => board.id === id)) return;
  state.activeBoardId = id;
  try { localStorage.setItem('dusk.relay.activeBoard', String(id)); } catch { /* private mode */ }
  renderChrome();
  renderBoard();
}

function stdioConfigFor(agentId) {
  const app = state.data.app;
  return {
    mcpServers: {
      'dusk-agent-relay': {
        command: app.nodePath,
        args: [app.shimEntryPath, '--agent', agentId],
      },
    },
  };
}

function handoffText(detail) {
  const { card, board } = detail;
  const agent = agentById(card.assigneeId);
  return [
    `@${agent ? '@' + agent.name + ' ' : ''}请接手 DuskAgentRelay 卡片 #${card.id}《${card.title}》。`,
    `看板：${board.name}`,
    `当前列：${columnLabel(board, card.columnId)}`,
    card.descriptionMd ? `任务说明：\n${card.descriptionMd}` : '',
    '',
    `请先用 MCP 工具 board_inbox 查看收件箱，再调用 get_card(card_id=${card.id}) 阅读完整上下文。完成后用 add_comment 记录结论和文件路径，再用 update_card 交给下一棒。`,
  ].filter(Boolean).join('\n');
}

/* ---------- Overlay: open, close, render ---------- */

function resetComposer() {
  state.composer = { content: '', mentions: new Set(), artifacts: '' };
}

function openOverlay(overlay) {
  if (!state.overlay) state.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.overlay = overlay;
  document.body.classList.add('has-overlay');
  renderOverlay();
  focusOverlay();
}

function closeOverlay() {
  state.overlay = null;
  state.drawer = null;
  state.drawerFresh = false;
  state.revealedSecret = null;
  overlayRoot.innerHTML = '';
  document.body.classList.remove('has-overlay');
  const target = state.lastFocus;
  state.lastFocus = null;
  if (target && document.contains(target)) target.focus?.();
}

function focusOverlay(selector = '[data-autofocus]') {
  const target = overlayRoot.querySelector(selector) || overlayRoot.querySelector('.modal, .drawer');
  if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
}

function renderOverlay() {
  if (!state.overlay) { overlayRoot.innerHTML = ''; return; }
  const oldScroll = overlayRoot.querySelector('.drawer-scroll')?.scrollTop ?? null;
  if (state.overlay.type === 'card') overlayRoot.innerHTML = renderDrawer();
  else if (state.overlay.type === 'card-form') overlayRoot.innerHTML = renderCardForm();
  else if (state.overlay.type === 'board-form') overlayRoot.innerHTML = renderBoardForm();
  else if (state.overlay.type === 'console') overlayRoot.innerHTML = renderConsole();
  const newScroll = overlayRoot.querySelector('.drawer-scroll');
  if (newScroll && oldScroll != null) newScroll.scrollTop = oldScroll;
}

function overlayModal(content, type, extraClass = '') {
  return `<div class="overlay overlay--modal" data-overlay-type="${type}"><div class="overlay-backdrop" data-action="close-overlay"></div><section class="modal ${extraClass}" role="dialog" aria-modal="true" tabindex="-1">${content}</section></div>`;
}

function renderCardForm() {
  const overlay = state.overlay;
  const board = activeBoard();
  const card = overlay.cardId ? state.data.cards.find((item) => item.id === overlay.cardId) : null;
  const columns = board?.columns || [];
  const defaultColumn = overlay.defaultColumnId || card?.columnId || 'backlog';
  const agents = state.data.agents.filter((agent) => agent.id !== 'system');
  const title = overlay.mode === 'edit' ? '编辑卡片' : '新建卡片';
  const sub = overlay.mode === 'edit' ? `#${String(card?.id || '').padStart(3, '0')} · 修改标题、说明与流转信息` : `放进「${esc(board?.name || '')}」`;
  const content = `
    <div class="modal-head"><div><h2>${title}</h2><p>${sub}</p></div><button class="icon-button" type="button" data-action="close-overlay" aria-label="关闭">${icon('close')}</button></div>
    <form data-form="card" novalidate>
      <div class="modal-body form-stack">
        <label class="field"><span>标题</span><input name="title" type="text" maxlength="200" required data-autofocus value="${esc(card?.title || '')}" placeholder="一句话说清要交接什么" autocomplete="off"></label>
        <label class="field"><span>任务说明（Markdown）</span><textarea name="descriptionMd" rows="6" maxlength="50000" placeholder="背景、验收点、不要踩的坑…">${esc(card?.descriptionMd || '')}</textarea></label>
        <div class="form-grid-3">
          <label class="field"><span>所在列</span><select name="columnId">${columns.map((column) => `<option value="${esc(column.id)}" ${column.id === defaultColumn ? 'selected' : ''}>${esc(column.label)}</option>`).join('')}</select></label>
          <label class="field"><span>负责人</span><select name="assigneeId"><option value="">未指派</option>${agents.map((agent) => `<option value="${esc(agent.id)}" ${agent.id === card?.assigneeId ? 'selected' : ''}>${esc(agent.name)}</option>`).join('')}</select></label>
          <label class="field"><span>优先级</span><select name="priority">${Object.entries(PRIORITY_LABELS).map(([value, label]) => `<option value="${value}" ${(card?.priority || 'normal') === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        </div>
        <p class="form-note">新建卡片不会自动唤醒负责人；只有之后实际转派，或在留言里 @ 到对方，才会进入该 Agent 的触发器评估。</p>
        <p class="form-error" role="alert"></p>
      </div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-overlay">取消</button><button class="button button--primary" type="submit">${overlay.mode === 'edit' ? '保存修改' : '创建卡片'}</button></div>
    </form>`;
  return overlayModal(content, 'card-form');
}

function renderBoardForm() {
  const board = activeBoard();
  const defaultPath = board?.workspacePath || state.data.app.rootDir;
  const content = `
    <div class="modal-head"><div><h2>新建看板</h2><p>每个看板都有相同的五列标准接力流程。</p></div><button class="icon-button" type="button" data-action="close-overlay" aria-label="关闭">${icon('close')}</button></div>
    <form data-form="board" novalidate>
      <div class="modal-body form-stack">
        <label class="field"><span>看板名称</span><input name="name" type="text" maxlength="80" required data-autofocus placeholder="例如：周五一上线" autocomplete="off"></label>
        <label class="field"><span>工作目录（绝对路径或相对仓库目录）</span><input name="workspacePath" type="text" required value="${esc(defaultPath)}" spellcheck="false" autocomplete="off"></label>
        <p class="form-note">工作目录会写进唤醒事件，方便接手的 Agent 找到本地项目；不会自动扫描或修改目录里的文件。</p>
        <p class="form-error" role="alert"></p>
      </div>
      <div class="modal-footer"><button class="button" type="button" data-action="close-overlay">取消</button><button class="button button--primary" type="submit">创建看板</button></div>
    </form>`;
  return overlayModal(content, 'board-form');
}

function renderDrawer() {
  const overlay = state.overlay;
  const summary = state.data.cards.find((card) => card.id === overlay.cardId);
  const detail = state.drawer?.detail;
  const card = detail?.card || summary;
  const board = detail?.board || activeBoard();
  if (!card) {
    return '<div class="overlay" data-overlay-type="card"><div class="overlay-backdrop" data-action="close-overlay"></div><aside class="drawer" role="dialog" aria-modal="true"><div class="drawer-loading">这张卡片不在当前快照里。</div></aside></div>';
  }
  const agent = agentById(card.assigneeId);
  const header = `
    <header class="drawer-head">
      <div class="drawer-head-top"><span class="drawer-kicker">卡片 #${String(card.id).padStart(3, '0')} / ${esc(columnLabel(board, card.columnId))}</span><button class="icon-button" type="button" data-action="close-overlay" aria-label="关闭卡片" data-autofocus>${icon('close')}</button></div>
      <h2 class="drawer-title" id="drawer-title">${esc(card.title)}</h2>
      <div class="drawer-meta"><span>${esc(agent?.name || '未指派')}</span><span>/</span><span>${esc(PRIORITY_LABELS[card.priority] || card.priority)}优先级</span><span>/</span><span>${esc(relativeTime(card.updatedAt))}更新</span></div>
      <div class="drawer-actions"><button class="button button--accent button--sm" type="button" data-action="copy-handoff">${icon('copy', 'icon--sm')}复制交接指令</button><button class="button button--sm" type="button" data-action="edit-card">${icon('edit', 'icon--sm')}编辑说明</button></div>
    </header>`;
  if (!detail) {
    const loading = state.drawer?.error
      ? `<div class="drawer-loading"><div><p>读取失败：${esc(state.drawer.error)}</p><button class="button" type="button" data-action="refresh-drawer">重试</button></div></div>`
      : '<div class="drawer-loading">正在把时间线搬过来…</div>';
    return `<div class="overlay" data-overlay-type="card"><div class="overlay-backdrop" data-action="close-overlay"></div><aside class="drawer" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="drawer-title">${header}${loading}</aside></div>`;
  }
  const cardsById = state.data.cards.find((item) => item.id === card.id) || card;
  const columns = board.columns;
  const assignees = state.data.agents.filter((item) => item.id !== 'system');
  const mentionAgents = state.data.agents.filter((item) => !item.builtin);
  const blockedCallout = card.columnId === 'blocked'
    ? `<div class="blocked-callout"><strong>这张卡片正在等人工介入</strong><p>通常是连续自动跳数到顶、还在冷却期，或有人手动放到了待人工列。复位会清零跳数和冷却窗口；它不会自动补发被拦下的唤醒。</p><button class="button button--danger button--sm" type="button" data-action="reset-card">${icon('rotate', 'icon--sm')}复位到待处理</button></div>`
    : '';
  const freshBanner = `<div class="fresh-banner" id="drawer-fresh-banner" ${state.drawerFresh ? '' : 'hidden'}><span>有新动态。先保存你写了一半的批示，再刷新时间线。</span><button class="button button--sm" type="button" data-action="refresh-drawer">刷新时间线</button></div>`;
  const routing = `
    <div class="routing-panel" aria-label="卡片流转">
      <label class="field"><span>流转到</span><select data-card-field="columnId" aria-label="流转列">${columns.map((column) => `<option value="${esc(column.id)}" ${column.id === card.columnId ? 'selected' : ''}>${esc(column.label)}</option>`).join('')}</select></label>
      <label class="field"><span>交给谁</span><select data-card-field="assigneeId" aria-label="负责人"><option value="">未指派</option>${assignees.map((item) => `<option value="${esc(item.id)}" ${item.id === card.assigneeId ? 'selected' : ''}>${esc(item.name)}（${esc(item.id)}）</option>`).join('')}</select></label>
      <label class="field"><span>优先级</span><select data-card-field="priority" aria-label="优先级">${Object.entries(PRIORITY_LABELS).map(([value, label]) => `<option value="${value}" ${value === card.priority ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    </div>`;
  const description = card.descriptionMd
    ? `<div class="prose">${renderMarkdown(card.descriptionMd)}</div>`
    : '<p class="form-note">这张卡片还没有任务说明。</p>';
  const timeline = detail.comments.length
    ? detail.comments.map(renderComment).join('')
    : '<div class="empty-timeline">时间线还是空的。以 Human 身份写下第一条批示，或者把交接指令贴给 Agent。</div>';
  const mentionButtons = mentionAgents.map((item) => `<button class="mention-toggle" type="button" data-action="toggle-mention" data-id="${esc(item.id)}" aria-pressed="${state.composer.mentions.has(item.id) ? 'true' : 'false'}" title="${esc(item.name)}">@@${esc(item.id)}</button>`).join('');
  const composer = `
    <form class="composer" data-form="comment" data-card-id="${card.id}">
      <div class="composer-box">
        <label class="visually-hidden" for="composer-text">以 Human 身份留言</label>
        <textarea id="composer-text" placeholder="以 @Human 身份写批示，支持 Markdown…" maxlength="20000">${esc(state.composer.content)}</textarea>
        <div class="composer-tools">${mentionButtons}<button class="button button--primary button--sm composer-send" id="composer-submit" type="submit" ${state.composer.content.trim() ? '' : 'disabled'}>${icon('send', 'icon--sm')}发送批示</button></div>
        <details class="composer-details" ${state.composer.artifacts ? 'open' : ''}><summary>附上本地文件路径（每行一个）</summary><textarea id="composer-artifacts" placeholder="例如：src/core/hub.js&#10;docs/MCP.md">${esc(state.composer.artifacts)}</textarea></details>
      </div>
      <p class="composer-hint">留言会即时保存并推给看板上的其他窗口。所有 Human 留言都会重置这张卡的跳数与冷却窗口。</p>
    </form>`;
  return `<div class="overlay" data-overlay-type="card"><div class="overlay-backdrop" data-action="close-overlay"></div>
    <aside class="drawer" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="drawer-title">
      ${header}
      <div class="drawer-scroll">
        ${freshBanner}
        ${blockedCallout}
        <div class="drawer-section"><div class="section-label"><span>交接面板</span><span>Human 可任意移动</span></div>${routing}</div>
        <div class="drawer-section"><div class="section-label"><span>任务说明</span><span>Markdown</span></div>${description}</div>
        <div class="drawer-section"><div class="section-label"><span>时间线</span><span>${detail.comments.length} 条留言</span></div><div class="timeline">${timeline}</div></div>
      </div>
      ${composer}
    </aside>
  </div>`;
}

function renderComment(comment) {
  const author = comment.author || agentById(comment.authorId) || { name: comment.authorId, role: 'Agent', avatarColor: '#0a7858' };
  const kind = comment.authorId === 'human' ? 'comment--human' : comment.authorId === 'system' ? 'comment--system' : '';
  const mentions = comment.mentions?.length ? `<div class="comment-mentions">${comment.mentions.map((id) => `<span class="mention-chip">@@${esc(id)}</span>`).join('')}</div>` : '';
  const artifacts = comment.artifacts?.length ? `<div class="artifact-list">${comment.artifacts.map((path) => `<button type="button" class="artifact" data-action="copy-value" data-copy="${esc(path)}" title="复制路径：${esc(path)}">${icon('file', 'icon--sm')}<span>${esc(path)}</span></button>`).join('')}</div>` : '';
  return `<article class="comment ${kind}">
    ${avatarHtml(author)}
    <div class="comment-main">
      <div class="comment-head"><span class="comment-author">${esc(author.name)}</span><span class="comment-role">${esc(author.role || 'Agent')}</span><time class="comment-time" datetime="${esc(comment.createdAt)}" title="${esc(fullTime(comment.createdAt))}">${esc(relativeTime(comment.createdAt))}</time></div>
      <div class="comment-bubble"><div class="prose">${renderMarkdown(comment.contentMd)}</div>${mentions}${artifacts}</div>
    </div>
  </article>`;
}

function renderConsole() {
  const tab = state.consoleTab;
  const logsCount = state.data.logs.length;
  const tabs = [['access', '接入与复制'], ['automation', '自动触发'], ['logs', `运行日志（${logsCount}）`]];
  const content = `
    <div class="modal-head"><div><h2>把 Agent 接到同一块看板</h2><p>接入配置只读地生成在本机；触发器和命令只从这里由 Human 配置。</p></div><button class="icon-button" type="button" data-action="close-overlay" aria-label="关闭接入面板" data-autofocus>${icon('close')}</button></div>
    <div class="console-tabs" role="tablist" aria-label="接入与自动触发">${tabs.map(([id, label]) => `<button class="console-tab" type="button" role="tab" aria-selected="${tab === id ? 'true' : 'false'}" data-action="console-tab" data-tab="${id}">${label}</button>`).join('')}</div>
    <div class="console-body">${tab === 'logs' ? renderLogsTab() : tab === 'automation' ? renderAutomationTab() : renderAccessTab()}</div>`;
  return `<div class="overlay overlay--modal" data-overlay-type="console"><div class="overlay-backdrop" data-action="close-overlay"></div><section class="modal modal--wide" role="dialog" aria-modal="true" tabindex="-1" aria-label="接入与自动触发">${content}</section></div>`;
}

function renderAccessTab() {
  const agents = activeMcpAgents();
  const selectedId = state.consoleAgentId && agents.some((agent) => agent.id === state.consoleAgentId) ? state.consoleAgentId : (agents[0]?.id || 'your-agent');
  const selected = agents.find((agent) => agent.id === selectedId) || null;
  const configText = JSON.stringify(stdioConfigFor(selectedId), null, 2);
  const httpText = ['POST ' + state.data.app.url + '/mcp', 'X-Agent-Id: ' + selectedId, 'Content-Type: application/json', 'Accept: application/json, text/event-stream', '', '// 推荐直接用左侧 stdio 配置：由官方 MCP 客户端处理握手和会话头。'].join('\n');
  const roster = state.data.agents.map((agent) => `<span class="roster-item">${avatarHtml(agent)}<span>${esc(agent.name)}</span><small>${agent.clientType === 'webui' ? '本地' : agent.clientType === 'system' ? '系统' : esc(agent.clientType)}</small></span>`).join('');
  const selector = agents.length
    ? `<label class="field"><span>配置给哪个 Agent</span><select id="console-agent-select" data-change="console-agent">${agents.map((agent) => `<option value="${esc(agent.id)}" ${agent.id === selectedId ? 'selected' : ''}>${esc(agent.name)}（${esc(agent.id)}）</option>`).join('')}</select></label>`
    : '<p class="form-note">还没有 MCP Agent 登记。任一端第一次带 X-Agent-Id 调工具就会自动登记；下面先用 <code>your-agent</code> 做占位，记得换成你实际传的 id。</p>';
  const identity = selected
    ? `<div class="identity-form"><form class="form-stack" data-form="identity" data-agent-id="${esc(selected.id)}"><div class="form-grid-2"><label class="field"><span>显示名</span><input name="name" type="text" maxlength="60" required value="${esc(selected.name)}"></label><label class="field"><span>分工</span><input name="role" type="text" maxlength="80" value="${esc(selected.role)}"></label></div><div class="form-grid-2"><label class="field"><span>头像色</span><input name="avatarColor" type="color" value="${safeColor(selected.avatarColor)}"></label><div class="field" style="justify-content:flex-end"><button class="button button--sm" type="submit">保存身份名片</button></div></div><p class="form-error" role="alert"></p></form></div>`
    : '';
  return `<div class="access-layout">
    <div class="access-column">
      <h3>两段配置，接上就能用</h3>
      <p>先选一个 Agent 身份。真实的 MCP 客户端启动时会自动做握手；身份只用来区分谁在读、谁在写，不是登录鉴权。服务只监听本机回环地址。</p>
      ${selector}
      <div class="agent-roster" aria-label="已登记身份">${roster}</div>
      <div class="config-block">
        <div class="config-block-head"><span class="config-block-title">stdio 配置 · mcpServers JSON</span><button class="inline-copy code-copy" type="button" data-action="copy-value" data-copy="${esc(configText)}">${icon('copy', 'icon--sm')}复制配置</button></div>
        <pre><code>${esc(configText)}</code></pre>
      </div>
      <div class="config-block">
        <div class="config-block-head"><span class="config-block-title">HTTP 接入 · 无状态 Streamable HTTP</span><button class="inline-copy code-copy" type="button" data-action="copy-value" data-copy="${esc(httpText)}">${icon('copy', 'icon--sm')}复制说明</button></div>
        <pre><code>${esc(httpText)}</code></pre>
      </div>
    </div>
    <div class="access-column">
      <h3>交接约定</h3>
      <p>在 Agent 的项目规则里贴上这三句，手动协作就能跑通：<br><strong>动手前 board_inbox → 读卡 get_card → 收工 add_comment + update_card。</strong></p>
      <div class="status-note">五个 MCP Tools：<code>board_inbox</code>、<code>get_card</code>、<code>create_card</code>、<code>add_comment</code>、<code>update_card</code>。两个只读 Resources：<code>relay://board/summary</code> 和 <code>relay://cards/{id}</code>。</div>
      <p style="margin-top:12px">MCP 调用方不能冒充 <code>human</code> 或 <code>system</code>。人工操作只从本机控制台进入，所以人类批示会真正重置跳数与冷却窗口。</p>
      ${identity}
    </div>
  </div>`;
}

function renderTriggerForm(agent, trigger) {
  const config = trigger?.config || {};
  const mode = trigger?.mode || 'manual';
  const argsText = Array.isArray(config.args) ? config.args.join('\n') : '';
  const reveal = state.revealedSecret
    ? `<div class="secret-note"><strong>新签名密钥（只显示这一次，请现在复制）</strong><code>${esc(state.revealedSecret)}</code><button class="inline-copy" type="button" data-action="copy-value" data-copy="${esc(state.revealedSecret)}">${icon('copy', 'icon--sm')}复制密钥</button></div>`
    : '';
  const secretInfo = trigger?.hasSecret ? '已经保存过签名密钥；界面不回显旧值。勾选下方选项可以在下次保存时轮换。' : '首次保存 Webhook 时会自动生成签名密钥，并在这里显示一次。';
  return `
    <form class="trigger-form" data-form="trigger" data-agent-id="${esc(agent.id)}" novalidate>
      <h3>${esc(agent.name)} 的唤醒规则</h3>
      <p class="lead">${esc(agent.id)} · ${esc(agent.role)}。保存前不会执行任何东西；默认是 Manual。</p>
      <div class="form-grid-3">
        <label class="field"><span>模式</span><select name="mode" id="trigger-mode">${[['manual', 'Manual · 不主动唤起'], ['cli', 'CLI · 启动本地 .exe'], ['webhook', 'Webhook · 本机 HTTP']].map(([value, label]) => `<option value="${value}" ${mode === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
        <label class="field"><span>连续自动跳数上限</span><input name="maxHops" type="number" min="1" max="100" required value="${trigger?.maxHops ?? 5}"></label>
        <label class="field"><span>冷却窗口（秒）</span><input name="cooldownSec" type="number" min="0" max="3600" required value="${trigger?.cooldownSec ?? 30}"></label>
      </div>
      <label class="check-row" style="margin-top:10px"><input name="enabled" type="checkbox" ${trigger?.enabled ? 'checked' : ''} ${mode === 'manual' ? 'disabled' : ''}><span>保存后启用自动唤醒。取消勾选则保留配置但不触发。</span></label>
      <div class="trigger-section" data-mode-section="cli" ${mode === 'cli' ? '' : 'hidden'}>
        <div class="form-stack">
          <div class="form-grid-2">
            <label class="field"><span>程序（.exe 绝对路径）</span><input name="program" type="text" value="${esc(config.program || state.data.app.nodePath)}" spellcheck="false"></label>
            <label class="field"><span>工作目录（绝对路径）</span><input name="cwd" type="text" value="${esc(config.cwd || (activeBoard()?.workspacePath || state.data.app.rootDir))}" spellcheck="false"></label>
          </div>
          <label class="field"><span>参数（每行一个；可用 {card_id} {board_id} {agent_id} {prompt} {title} {reason}）</span><textarea name="args" rows="3" spellcheck="false" placeholder="每行一个参数，例如 {card_id} 或 {agent_id}">${esc(argsText)}</textarea></label>
          <label class="field" style="max-width:180px"><span>超时（秒，1–120）</span><input name="timeoutSec" type="number" min="1" max="120" value="${config.timeoutSec ?? 30}"></label>
          <p class="form-note">不会经过 shell，参数逐项传递；占位符只替换单个参数。命令解释器和脚本宿主会被拒绝。测试时可以把程序指向 node.exe，参数第一行填脚本绝对路径。</p>
        </div>
      </div>
      <div class="trigger-section" data-mode-section="webhook" ${mode === 'webhook' ? '' : 'hidden'}>
        <div class="form-stack">
          <div class="form-grid-2">
            <label class="field"><span>URL（只允许回环 http://）</span><input name="url" type="text" placeholder="http://127.0.0.1:8787/dusk-hook" value="${esc(config.url || '')}" spellcheck="false"></label>
            <label class="field"><span>超时（秒，1–120）</span><input name="timeoutSec" type="number" min="1" max="120" value="${config.timeoutSec ?? 30}"></label>
          </div>
          <label class="check-row"><input name="rotateSecret" type="checkbox"><span>下次保存时轮换签名密钥</span></label>
          <p class="form-note">${secretInfo} 请求体是结构化 JSON，带 <code>X-Dusk-Timestamp</code> 和 <code>X-Dusk-Signature: sha256=…</code> 签名头。</p>
          ${reveal}
        </div>
      </div>
      <div class="trigger-actions"><button class="button button--primary" type="submit">保存触发设置</button><span class="form-note">状态修改、留言和触发日志会立刻反映到看板。</span></div>
      <p class="form-error" role="alert"></p>
    </form>`;
}

function renderAutomationTab() {
  const agents = activeMcpAgents();
  if (!agents.length) {
    return '<div class="empty-state">还没有 MCP Agent。先去「接入与复制」注册一个，再回来给它配置唤醒规则。</div>';
  }
  const selectedId = state.triggerAgentId && agents.some((agent) => agent.id === state.triggerAgentId) ? state.triggerAgentId : agents[0].id;
  state.triggerAgentId = selectedId;
  const selected = agents.find((agent) => agent.id === selectedId);
  const trigger = triggerFor(selectedId);
  const rows = agents.map((agent) => {
    const item = triggerFor(agent.id);
    const modeLabel = !item || item.mode === 'manual' ? 'Manual' : item.enabled ? item.mode.toUpperCase() : item.mode.toUpperCase() + ' · 未启用';
    return `<button class="trigger-agent-button" type="button" data-action="select-trigger-agent" data-id="${esc(agent.id)}" aria-pressed="${agent.id === selectedId ? 'true' : 'false'}">${avatarHtml(agent)}<span class="trigger-agent-text"><strong>${esc(agent.name)}</strong><small>${modeLabel}</small></span></button>`;
  }).join('');
  return `<div class="automation-layout"><div><h3 class="console-section-title">给谁自动接力？</h3><div class="trigger-agent-list">${rows}</div><p class="form-note" style="margin-top:12px">全局总闸在顶栏。暂停只拦新唤醒，不会自动补发旧事件。</p></div><div>${renderTriggerForm(selected, trigger)}</div></div>`;
}

function renderLogsTab() {
  const logs = state.data.logs;
  if (!logs.length) {
    return '<div class="empty-state">还没有触发记录。默认所有 Agent 都是 Manual；在「自动触发」里为一个 Agent 选择 CLI 或 Webhook 并启用，然后转派卡片或 @ 它，就会在这里看到每一次投递的结果。</div>';
  }
  const list = logs.map((log) => {
    const details = [];
    if (log.errorMsg) details.push('<pre>错误：' + esc(log.errorMsg) + '</pre>');
    if (log.stdoutTail) details.push('<pre>stdout / 响应摘要：\n' + esc(log.stdoutTail) + '</pre>');
    if (log.stderrTail) details.push('<pre>stderr：\n' + esc(log.stderrTail) + '</pre>');
    return `<article class="log-row">
      <span class="status-badge" data-status="${esc(log.status)}">${esc(STATUS_LABELS[log.status] || log.status)}</span>
      <div class="log-main"><p class="log-title"><button class="button button--quiet button--sm" type="button" data-action="open-card" data-id="${log.cardId}" style="padding:0;min-height:0">#${log.cardId} ${esc(log.cardTitle)}</button></p><p class="log-meta">${esc(log.agentId)} / ${esc((REASON_LABELS[log.reason] || log.reason))} / ${esc(log.mode)} / ${log.durationMs} ms</p>${log.errorMsg ? '<p class="log-error">' + esc(log.errorMsg) + '</p>' : ''}</div>
      <time class="log-time" datetime="${esc(log.firedAt)}" title="${esc(fullTime(log.firedAt))}">${esc(relativeTime(log.firedAt))}</time>
      ${details.length ? '<details class="log-details"><summary>查看输出与错误</summary>' + details.join('') + '</details>' : ''}
    </article>`;
  }).join('');
  return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px"><h3 class="console-section-title" style="margin:0">投递与熔断记录</h3><button class="button button--sm" type="button" data-action="refresh-logs">${icon('refresh', 'icon--sm')}刷新</button></div><div class="logs-list">${list}</div>`;
}

/* ---------- Async actions ---------- */

async function openCard(cardId) {
  hideSearch();
  if (!state.data?.cards.some((card) => card.id === cardId)) { showToast('找不到这张卡片。', 'error'); return; }
  state.overlay = { type: 'card', cardId };
  document.body.classList.add('has-overlay');
  if (!state.lastFocus && !document.querySelector('.overlay')) state.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state.drawer = { loading: true, error: null, detail: null };
  state.drawerFresh = false;
  resetComposer();
  renderOverlay();
  focusOverlay();
  try {
    const detail = await api('/api/cards/' + cardId);
    if (state.overlay?.type === 'card' && state.overlay.cardId === cardId) {
      state.drawer = { loading: false, error: null, detail };
      renderOverlay();
    }
  } catch (error) {
    if (state.overlay?.type === 'card' && state.overlay.cardId === cardId) {
      state.drawer = { loading: false, error: error.message, detail: null };
      renderOverlay();
    }
  }
}

async function refreshDrawer({ scrollBottom = false } = {}) {
  if (state.overlay?.type !== 'card') return;
  const cardId = state.overlay.cardId;
  try {
    const detail = await api('/api/cards/' + cardId);
    if (state.overlay?.type !== 'card' || state.overlay.cardId !== cardId) return;
    state.drawer = { loading: false, error: null, detail };
    state.drawerFresh = false;
    renderOverlay();
    if (scrollBottom) {
      const scroll = overlayRoot.querySelector('.drawer-scroll');
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
      document.getElementById('composer-text')?.focus({ preventScroll: true });
    }
  } catch (error) {
    showToast(error.message || '刷新卡片失败', 'error');
  }
}

function scheduleDrawerRefresh() {
  clearTimeout(state.drawerRefreshTimer);
  state.drawerRefreshTimer = setTimeout(() => { void refreshDrawer(); }, 90);
}

function openCardForm(mode, card = null, defaultColumnId = null) {
  state.overlay = { type: 'card-form', mode, cardId: card?.id ?? null, defaultColumnId };
  document.body.classList.add('has-overlay');
  if (!state.lastFocus) state.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  renderOverlay();
  focusOverlay();
}

function openBoardForm() {
  state.overlay = { type: 'board-form' };
  document.body.classList.add('has-overlay');
  state.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  renderOverlay();
  focusOverlay();
}

function openConsole(tab = 'access') {
  state.consoleTab = tab;
  state.revealedSecret = null;
  state.overlay = { type: 'console' };
  document.body.classList.add('has-overlay');
  if (!state.lastFocus || !document.querySelector('.overlay')) state.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  renderOverlay();
  focusOverlay();
}

async function updateCardFields(cardId, patch, okMessage = '卡片已更新') {
  try {
    const detail = await api('/api/cards/' + cardId, { method: 'PATCH', body: patch });
    await refreshBootstrap({ silent: true });
    if (state.overlay?.type === 'card' && state.overlay.cardId === cardId) {
      state.drawer = { loading: false, error: null, detail };
      renderOverlay();
    }
    showToast(okMessage);
    return true;
  } catch (error) {
    showToast(error.message || '更新卡片失败', 'error');
    if (state.overlay?.type === 'card' && state.overlay.cardId === cardId) await refreshDrawer();
    return false;
  }
}

async function resetCard(cardId) {
  try {
    const detail = await api('/api/cards/' + cardId + '/reset', { method: 'POST', body: {} });
    await refreshBootstrap({ silent: true });
    if (state.overlay?.type === 'card' && state.overlay.cardId === cardId) {
      state.drawer = { loading: false, error: null, detail };
      renderOverlay();
    }
    showToast('已复位到待处理，跳数与冷却窗口清零');
  } catch (error) { showToast(error.message || '复位失败', 'error'); }
}

function showFormError(form, message) {
  const box = form.querySelector('.form-error');
  if (box) box.textContent = message || '';
  else showToast(message, 'error');
}

async function submitBoardForm(form) {
  const data = new FormData(form);
  const name = String(data.get('name') || '').trim();
  const workspacePath = String(data.get('workspacePath') || '').trim();
  if (!name) { showFormError(form, '请填写看板名称。'); form.elements.name.focus(); return; }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true; showFormError(form, '');
  try {
    const result = await api('/api/boards', { method: 'POST', body: { name, workspacePath } });
    state.activeBoardId = result.board.id;
    try { localStorage.setItem('dusk.relay.activeBoard', String(result.board.id)); } catch { /* ignore */ }
    closeOverlay();
    await refreshBootstrap({ silent: true });
    showToast('看板已创建');
  } catch (error) { showFormError(form, error.message); button.disabled = false; }
}

async function submitCardForm(form) {
  const overlay = state.overlay;
  if (!overlay || overlay.type !== 'card-form') return;
  const data = new FormData(form);
  const title = String(data.get('title') || '').trim();
  const descriptionMd = String(data.get('descriptionMd') || '');
  const columnId = String(data.get('columnId') || 'backlog');
  const assigneeRaw = String(data.get('assigneeId') || '');
  const priority = String(data.get('priority') || 'normal');
  if (!title) { showFormError(form, '标题不能为空。'); form.elements.title.focus(); return; }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true; showFormError(form, '');
  try {
    let detail;
    if (overlay.mode === 'edit') {
      detail = await api('/api/cards/' + overlay.cardId, { method: 'PATCH', body: { title, descriptionMd, columnId, assigneeId: assigneeRaw || null, priority } });
    } else {
      const board = activeBoard();
      if (!board) throw new Error('没有可用的看板');
      detail = await api('/api/cards', { method: 'POST', body: { boardId: board.id, title, descriptionMd, columnId, assigneeId: assigneeRaw || null, priority } });
    }
    await refreshBootstrap({ silent: true });
    if (overlay.mode === 'edit') {
      state.overlay = { type: 'card', cardId: overlay.cardId };
      state.drawer = { loading: false, error: null, detail };
      state.drawerFresh = false;
      resetComposer();
      renderOverlay();
      focusOverlay();
      showToast('卡片说明已保存');
    } else {
      closeOverlay();
      showToast('卡片已创建');
    }
  } catch (error) { showFormError(form, error.message); button.disabled = false; }
}

async function submitComment(form) {
  const cardId = Number(form.dataset.cardId);
  const contentMd = state.composer.content.trim();
  const mentions = [...state.composer.mentions];
  const artifacts = state.composer.artifacts.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!contentMd) { showToast('批示不能为空', 'error'); document.getElementById('composer-text')?.focus(); return; }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/cards/' + cardId + '/comments', { method: 'POST', body: { contentMd, mentions, artifacts } });
    resetComposer();
    await refreshBootstrap({ silent: true });
    await refreshDrawer({ scrollBottom: true });
    showToast('批示已写入时间线');
  } catch (error) {
    showToast(error.message || '发送批示失败', 'error');
    button.disabled = false;
  }
}

async function submitTriggerForm(form) {
  const agentId = form.dataset.agentId;
  const data = new FormData(form);
  const mode = String(data.get('mode') || 'manual');
  const body = {
    mode,
    enabled: form.elements.enabled.checked,
    maxHops: Number(data.get('maxHops')),
    cooldownSec: Number(data.get('cooldownSec')),
  };
  if (mode === 'cli') {
    const args = String(data.get('args') || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    body.config = { program: String(data.get('program') || '').trim(), args, cwd: String(data.get('cwd') || '').trim(), timeoutSec: Number(data.get('timeoutSec') || 30) };
  } else if (mode === 'webhook') {
    body.config = { url: String(data.get('url') || '').trim(), timeoutSec: Number(data.get('timeoutSec') || 30), rotateSecret: form.elements.rotateSecret.checked };
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true; showFormError(form, '');
  try {
    const result = await api('/api/triggers/' + encodeURIComponent(agentId), { method: 'PUT', body });
    state.revealedSecret = result.revealedSecret || null;
    state.triggerAgentId = agentId;
    await refreshBootstrap({ silent: true });
    renderOverlay();
    showToast(mode === 'manual' ? '已切回 Manual' : result.trigger.enabled ? '触发设置已保存并启用' : '触发设置已保存（未启用）');
  } catch (error) { showFormError(form, error.message); button.disabled = false; }
}

async function submitIdentityForm(form) {
  const agentId = form.dataset.agentId;
  const data = new FormData(form);
  const body = { name: String(data.get('name') || '').trim(), role: String(data.get('role') || '').trim(), avatarColor: String(data.get('avatarColor') || '#0a7858') };
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true; showFormError(form, '');
  try {
    await api('/api/agents/' + encodeURIComponent(agentId), { method: 'PATCH', body });
    await refreshBootstrap({ silent: true });
    renderOverlay();
    showToast('Agent 身份名片已保存');
  } catch (error) { showFormError(form, error.message); button.disabled = false; }
}

/* ---------- Search ---------- */

function hideSearch() {
  state.search.visible = false;
  searchPop.hidden = true;
}

function positionSearchPop() {
  const rect = searchInput.closest('.top-search').getBoundingClientRect();
  const width = searchPop.offsetWidth || 480;
  const left = Math.max(12, Math.min(window.innerWidth - width - 12, rect.right - width));
  searchPop.style.top = Math.round(rect.bottom + 8) + 'px';
  searchPop.style.left = Math.round(left) + 'px';
}

function renderSearchPop() {
  const search = state.search;
  if (!search.visible) { searchPop.hidden = true; return; }
  const query = search.query.trim();
  if (!query) { hideSearch(); return; }
  searchPop.hidden = false;
  if (search.loading) { searchPop.innerHTML = '<div class="search-empty">正在翻看板…</div>'; positionSearchPop(); return; }
  if (search.error) { searchPop.innerHTML = '<div class="search-empty">' + esc(search.error) + '</div>'; positionSearchPop(); return; }
  const data = search.data || { cards: [], comments: [] };
  if (!data.cards.length && !data.comments.length) { searchPop.innerHTML = '<div class="search-empty">没有找到与“' + esc(query) + '”相关的卡片或留言。</div>'; positionSearchPop(); return; }
  const cards = data.cards.length ? '<div class="search-group-label">卡片</div>' + data.cards.map((card) => '<button class="search-result" type="button" data-action="open-card" data-id="' + card.id + '"><strong>#' + String(card.id).padStart(3, '0') + ' ' + esc(card.title) + '</strong><span>' + esc(columnLabel(activeBoard(), card.columnId)) + ' / ' + esc(PRIORITY_LABELS[card.priority] || card.priority) + '</span></button>').join('') : '';
  const comments = data.comments.length ? '<div class="search-group-label">留言</div>' + data.comments.map((hit) => '<button class="search-result" type="button" data-action="open-card" data-id="' + hit.cardId + '"><strong>#' + hit.cardId + ' ' + esc(hit.cardTitle) + '</strong><span>' + esc(hit.authorName) + '：' + esc(hit.snippet) + '</span></button>').join('') : '';
  searchPop.innerHTML = '<div class="search-pop-head"><span>搜索“' + esc(query) + '”</span><span>点击结果打开卡片</span></div>' + cards + comments;
  positionSearchPop();
}

async function runSearch(query) {
  const token = ++state.search.seq;
  state.search.loading = true;
  state.search.error = null;
  state.search.visible = true;
  renderSearchPop();
  try {
    const data = await api('/api/search?q=' + encodeURIComponent(query));
    if (token !== state.search.seq) return;
    state.search.data = data;
    state.search.loading = false;
    renderSearchPop();
  } catch (error) {
    if (token !== state.search.seq) return;
    state.search.loading = false;
    state.search.error = error.message || '搜索失败';
    renderSearchPop();
  }
}

function onSearchInput() {
  const query = searchInput.value.trim();
  state.search.query = query;
  clearTimeout(state.search.timer);
  if (!query) { state.search.seq += 1; state.search.data = null; hideSearch(); return; }
  state.search.visible = true;
  state.search.timer = setTimeout(() => { void runSearch(query); }, 170);
}

/* ---------- WebSocket and realtime ---------- */

function handleRealtime(message) {
  if (!message || message.type === 'hello') return;
  scheduleBootstrapRefresh();
  if (state.overlay?.type === 'card') {
    const active = document.activeElement;
    const editing = active && active.closest && active.closest('#overlay-root') && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName);
    if (editing) {
      state.drawerFresh = true;
      const banner = document.getElementById('drawer-fresh-banner');
      if (banner) banner.hidden = false;
    } else {
      scheduleDrawerRefresh();
    }
  }
}

function connectWebSocket() {
  if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } }
  setConnection(state.wsAttempt ? 'offline' : 'connecting');
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws;
  try { ws = new WebSocket(protocol + '//' + location.host + '/ws'); } catch {
    setConnection('offline');
    setTimeout(connectWebSocket, Math.min(1000 * (2 ** state.wsAttempt), 10000));
    state.wsAttempt += 1;
    return;
  }
  state.ws = ws;
  ws.addEventListener('open', () => {
    state.wsAttempt = 0;
    setConnection('online');
    void refreshBootstrap({ silent: true });
  });
  ws.addEventListener('message', (event) => {
    try { handleRealtime(JSON.parse(event.data)); } catch { /* ignore malformed */ }
  });
  ws.addEventListener('close', () => {
    if (state.ws !== ws) return;
    setConnection('offline');
    const delay = Math.min(1000 * (2 ** Math.min(state.wsAttempt, 4)), 10000);
    state.wsAttempt += 1;
    setTimeout(() => { if (state.ws === ws || state.wsStatus === 'offline') connectWebSocket(); }, delay);
  });
  ws.addEventListener('error', () => { try { ws.close(); } catch { /* ignore */ } });
}

/* ---------- Events ---------- */

async function handleAction(target) {
  const action = target.dataset.action;
  if (action === 'switch-board') {
    const id = Number(target.dataset.id);
    if (state.overlay) closeOverlay();
    setActiveBoard(id);
  } else if (action === 'open-board-form') {
    openBoardForm();
  } else if (action === 'open-new-card') {
    if (!activeBoard()) { showToast('先创建或载入一个看板，再新建卡片。', 'info'); return; }
    openCardForm('create', null, target.dataset.column || null);
  } else if (action === 'open-card') {
    await openCard(Number(target.dataset.id));
  } else if (action === 'close-overlay') {
    closeOverlay();
  } else if (action === 'edit-card') {
    const id = state.overlay?.cardId;
    const card = state.drawer?.detail?.card || state.data.cards.find((item) => item.id === id);
    if (card) openCardForm('edit', card);
  } else if (action === 'copy-handoff') {
    if (state.drawer?.detail) await copyText(handoffText(state.drawer.detail), '交接指令已复制');
  } else if (action === 'copy-value') {
    await copyText(target.dataset.copy || '', '已复制');
  } else if (action === 'reset-card') {
    if (state.overlay?.type === 'card') await resetCard(state.overlay.cardId);
  } else if (action === 'toggle-pause') {
    const next = !state.data.settings.automationPaused;
    try {
      await api('/api/settings/automation', { method: 'PATCH', body: { paused: next } });
      await refreshBootstrap({ silent: true });
      showToast(next ? '全局自动触发已暂停；正在跑的投递不会被终止。' : '全局自动触发已恢复；被暂停拦下的旧事件不会补发。', next ? 'info' : 'success');
    } catch (error) { showToast(error.message || '切换失败', 'error'); }
  } else if (action === 'open-console') {
    openConsole(target.dataset.tab || 'access');
  } else if (action === 'console-tab') {
    state.consoleTab = target.dataset.tab || 'access';
    state.revealedSecret = null;
    renderOverlay();
    overlayRoot.querySelector('.console-tab[aria-selected="true"]')?.focus();
    if (state.consoleTab === 'logs') { await refreshBootstrap({ silent: true }); renderOverlay(); overlayRoot.querySelector('.console-tab[aria-selected="true"]')?.focus(); }
  } else if (action === 'select-trigger-agent') {
    state.triggerAgentId = target.dataset.id;
    state.revealedSecret = null;
    renderOverlay();
    focusOverlay('.trigger-agent-button[aria-pressed="true"]');
  } else if (action === 'refresh-drawer') {
    await refreshDrawer({ scrollBottom: true });
  } else if (action === 'refresh-logs') {
    await refreshBootstrap({ silent: true });
    renderOverlay();
    showToast('日志已刷新', 'info');
  } else if (action === 'toggle-mention') {
    const id = target.dataset.id;
    if (state.composer.mentions.has(id)) state.composer.mentions.delete(id); else state.composer.mentions.add(id);
    target.setAttribute('aria-pressed', state.composer.mentions.has(id) ? 'true' : 'false');
  } else if (action === 'seed-demo') {
    target.disabled = true;
    try {
      const result = await api('/api/demo/seed', { method: 'POST', body: {} });
      await refreshBootstrap({ silent: true });
      showToast(result.seeded ? '演示看板已载入' : '这里已经有一个看板了');
    } catch (error) { showToast(error.message || '载入演示失败', 'error'); target.disabled = false; }
  } else if (action === 'retry-bootstrap') {
    await refreshBootstrap();
  }
}

document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  if (target.disabled) return;
  void handleAction(target);
});

document.addEventListener('submit', (event) => {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  if (form.dataset.form === 'board') void submitBoardForm(form);
  else if (form.dataset.form === 'card') void submitCardForm(form);
  else if (form.dataset.form === 'comment') void submitComment(form);
  else if (form.dataset.form === 'trigger') void submitTriggerForm(form);
  else if (form.dataset.form === 'identity') void submitIdentityForm(form);
});

document.addEventListener('input', (event) => {
  const target = event.target;
  if (target.id === 'composer-text') {
    state.composer.content = target.value;
    const submit = document.getElementById('composer-submit');
    if (submit) submit.disabled = !target.value.trim();
  } else if (target.id === 'composer-artifacts') {
    state.composer.artifacts = target.value;
  }
});

document.addEventListener('change', (event) => {
  const target = event.target;
  if (target.matches('[data-card-field]')) {
    const cardId = state.overlay?.type === 'card' ? state.overlay.cardId : null;
    if (!cardId) return;
    const field = target.dataset.cardField;
    const value = field === 'assigneeId' ? (target.value || null) : target.value;
    void updateCardFields(cardId, { [field]: value }, '流转已更新');
  } else if (target.matches('[data-change="console-agent"]')) {
    state.consoleAgentId = target.value;
    state.revealedSecret = null;
    renderOverlay();
    focusOverlay('#console-agent-select');
  } else if (target.id === 'trigger-mode') {
    const form = target.closest('form');
    for (const section of form.querySelectorAll('[data-mode-section]')) section.hidden = section.dataset.modeSection !== target.value;
    if (form.elements.enabled) form.elements.enabled.disabled = target.value === 'manual';
  }
});

searchInput.addEventListener('input', onSearchInput);
searchInput.addEventListener('focus', () => { if (searchInput.value.trim()) { state.search.visible = true; state.search.query = searchInput.value.trim(); if (state.search.data) renderSearchPop(); else onSearchInput(); } });
document.addEventListener('pointerdown', (event) => {
  if (!state.search.visible) return;
  if (event.target.closest('#search-pop') || event.target.closest('.top-search')) return;
  hideSearch();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (state.search.visible) { hideSearch(); return; }
    if (state.overlay) { event.preventDefault(); closeOverlay(); return; }
  }
  if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !state.overlay) {
    const active = document.activeElement;
    const typing = active && (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || active.isContentEditable);
    if (!typing) { event.preventDefault(); searchInput.focus(); return; }
  }
  if (state.overlay && event.key === 'Tab') {
    const overlay = overlayRoot.querySelector('.overlay');
    if (!overlay) return;
    const focusable = [...overlay.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
  if (!state.overlay && (event.key === 'Enter' || event.key === ' ') && document.activeElement?.matches?.('.card[data-action="open-card"]')) {
    event.preventDefault();
    void openCard(Number(document.activeElement.dataset.id));
  }
});

// Drag and drop uses native HTML5 DnD; the drawer's routing selects are the keyboard path.
boardGrid.addEventListener('dragstart', (event) => {
  const card = event.target.closest?.('.card');
  if (!card) return;
  state.dragCardId = Number(card.dataset.id);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', card.dataset.id);
  }
  requestAnimationFrame(() => card.classList.add('is-dragging'));
});
boardGrid.addEventListener('dragend', (event) => {
  event.target.closest?.('.card')?.classList.remove('is-dragging');
  for (const column of boardGrid.querySelectorAll('.column')) column.classList.remove('is-drop-target');
  state.dragCardId = null;
});
boardGrid.addEventListener('dragover', (event) => {
  const column = event.target.closest?.('.column');
  if (!column || !state.dragCardId) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  for (const item of boardGrid.querySelectorAll('.column')) item.classList.toggle('is-drop-target', item === column);
});
boardGrid.addEventListener('dragleave', (event) => {
  const column = event.target.closest?.('.column');
  if (column && !column.contains(event.relatedTarget)) column.classList.remove('is-drop-target');
});
boardGrid.addEventListener('drop', (event) => {
  const column = event.target.closest?.('.column');
  if (!column) return;
  event.preventDefault();
  const rawId = event.dataTransfer?.getData('text/plain') || state.dragCardId;
  const cardId = Number(rawId);
  for (const item of boardGrid.querySelectorAll('.column')) item.classList.remove('is-drop-target');
  state.dragCardId = null;
  if (!cardId) return;
  const card = state.data.cards.find((item) => item.id === cardId);
  if (!card || card.columnId === column.dataset.column) return;
  void updateCardFields(cardId, { columnId: column.dataset.column }, '卡片已移到「' + (columnLabel(activeBoard(), column.dataset.column)) + '」');
});

window.addEventListener('resize', () => { if (state.search.visible) positionSearchPop(); });

window.addEventListener('beforeunload', () => {
  if (state.ws) { state.ws.onclose = null; try { state.ws.close(); } catch { /* ignore */ } }
});

async function boot() {
  setConnection('connecting');
  await refreshBootstrap();
  connectWebSocket();
}

void boot();
