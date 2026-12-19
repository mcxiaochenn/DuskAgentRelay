import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { Window } from 'happy-dom';
import WsWebSocket from 'ws';

import { PROJECT_ROOT } from '../src/server.js';
import { waitUntil, withRelay } from './helpers.js';

const WEB_DIR = path.join(PROJECT_ROOT, 'web');

function installGlobal(key, value, saved) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  try { Object.defineProperty(globalThis, key, { value, configurable: true, writable: true }); } catch { globalThis[key] = value; }
}

function restoreGlobals(saved) {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else { try { delete globalThis[key]; } catch { /* ignore */ } }
  }
}

async function mountUi(relayUrl) {
  const nativeFetch = globalThis.fetch;
  const window = new Window({ url: relayUrl, width: 1440, height: 1000 });
  const response = await nativeFetch(relayUrl);
  const html = (await response.text())
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<link[^>]*rel="stylesheet"[^>]*>/gi, '');
  window.document.write(html);

  const saved = new Map();
  const sockets = new Set();
  const origin = new URL(relayUrl).origin;
  class BrowserLikeWebSocket extends WsWebSocket {
    constructor(address, protocols) {
      if (protocols === undefined) super(address, { origin });
      else super(address, protocols, { origin });
      sockets.add(this);
      this.once('close', () => sockets.delete(this));
    }
  }
  const wrappedFetch = (input, init) => {
    const target = typeof input === 'string' ? new URL(input, relayUrl).toString() : input;
    return nativeFetch(target, init);
  };
  installGlobal('window', window, saved);
  installGlobal('document', window.document, saved);
  installGlobal('location', window.location, saved);
  installGlobal('localStorage', window.localStorage, saved);
  installGlobal('navigator', window.navigator, saved);
  installGlobal('HTMLElement', window.HTMLElement, saved);
  installGlobal('Node', window.Node, saved);
  installGlobal('Element', window.Element, saved);
  installGlobal('Event', window.Event, saved);
  installGlobal('CustomEvent', window.CustomEvent, saved);
  installGlobal('FormData', window.FormData, saved);
  installGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window), saved);
  installGlobal('getComputedStyle', window.getComputedStyle.bind(window), saved);
  installGlobal('fetch', wrappedFetch, saved);
  installGlobal('WebSocket', BrowserLikeWebSocket, saved);

  const moduleUrl = pathToFileURL(path.join(WEB_DIR, 'app.js')).href + '?ui-test=' + Date.now() + '-' + Math.random().toString(16).slice(2);
  await import(moduleUrl);

  return {
    window,
    document: window.document,
    cleanup: async () => {
      installGlobal('WebSocket', class DeadSocket { constructor() {} addEventListener() {} close() {} }, new Map());
      for (const socket of sockets) { try { socket.close(); } catch { /* ignore */ } }
      await new Promise((resolve) => setTimeout(resolve, 1200));
      try { window.close(); } catch { /* ignore */ }
      restoreGlobals(saved);
    },
  };
}

const q = (selector) => document.querySelector(selector);
const qa = (selector) => [...document.querySelectorAll(selector)];
const text = (selector) => (q(selector)?.textContent || '').replace(/\s+/g, ' ').trim();
const byText = (selector, needle) => qa(selector).find((node) => node.textContent.includes(needle));

function setValue(node, value, eventType = 'input') {
  node.value = value;
  node.dispatchEvent(new window.Event(eventType, { bubbles: true }));
}

function selectValue(node, value) {
  node.value = value;
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
}

function submit(form) {
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
}

test('UI: real local API, forms, timeline, routing, console, search, pause, board switch and live updates', async (t) => {
  const env = await withRelay({ demo: true });
  const ui = await mountUi(env.relay.url);
  t.after(async () => { await ui.cleanup(); await env.cleanup(); });
  const { relay } = env;
  const { document, window } = ui;

  await waitUntil(() => qa('.column').length === 5, { timeoutMs: 5000 });
  await waitUntil(() => text('#connection-label') === '实时连接', { timeoutMs: 5000 });
  assert.equal(text('#board-title'), 'DuskAgentRelay 首发接力');
  assert.equal(qa('.card').length, 5);
  assert.equal(qa('.column').length, 5);
  assert.equal(text('#board-meta').includes('1 / 5 已完成'), true);

  // Create a card through the form. Raw HTML and event handlers must appear as text, not execute.
  q('#new-card-button').click();
  await waitUntil(() => Boolean(q('form[data-form="card"]')));
  let form = q('form[data-form="card"]');
  setValue(form.querySelector('[name="title"]'), 'DOM 接管测试');
  setValue(form.querySelector('[name="descriptionMd"]'), '# 验收\n\n- 真实表单\n- <img src=x onerror="window.__xss=1">');
  selectValue(form.querySelector('[name="columnId"]'), 'backlog');
  selectValue(form.querySelector('[name="assigneeId"]'), 'forge');
  selectValue(form.querySelector('[name="priority"]'), 'high');
  window.__xss = undefined;
  submit(form);
  await waitUntil(() => !q('.overlay') && qa('.card').some((card) => card.textContent.includes('DOM 接管测试')), { timeoutMs: 5000 });
  const newCardNode = byText('.card', 'DOM 接管测试');
  const newCardId = Number(newCardNode.dataset.id);
  assert.ok(newCardId > 5);
  assert.equal(newCardNode.dataset.priority, 'high');

  // Open the drawer, render safe Markdown, post a Human comment with a mention and artifacts.
  newCardNode.click();
  await waitUntil(() => Boolean(q('#drawer-title') && q('#composer-text') && q('.routing-panel')), { timeoutMs: 5000 });
  assert.equal(text('#drawer-title'), 'DOM 接管测试');
  assert.equal(q('.prose img'), null);
  assert.equal(q('.prose').innerHTML.includes('&lt;img'), true);
  assert.equal(window.__xss, undefined);

  q('#composer-text').value = 'DOM 批示：**已收到** <b>纯文本</b>';
  q('#composer-text').dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(q('#composer-submit').disabled, false);
  q('[data-action="toggle-mention"][data-id="forge"]').click();
  assert.equal(q('[data-action="toggle-mention"][data-id="forge"]').getAttribute('aria-pressed'), 'true');
  setValue(q('#composer-artifacts'), 'src/core/hub.js\nREADME.md');
  submit(q('form[data-form="comment"]'));
  await waitUntil(() => q('.timeline')?.textContent.includes('DOM 批示') && q('#composer-text')?.value === '', { timeoutMs: 5000 });
  assert.equal(Boolean(q('.comment--human')), true);
  assert.ok(q('.timeline').textContent.includes('@forge'));
  assert.ok(qa('.artifact').some((node) => node.textContent.includes('src/core/hub.js')));
  assert.equal(q('.timeline b'), null, 'raw HTML in comment stays text');
  assert.equal(q('.timeline').innerHTML.includes('&lt;b&gt;'), true);

  // Human routing controls move the card and keep the drawer in sync.
  selectValue(q('[data-card-field="columnId"]'), 'in_progress');
  await waitUntil(() => text('.drawer-kicker').includes('进行中'), { timeoutMs: 5000 });
  assert.equal(q('[data-card-field="columnId"]').value, 'in_progress');
  assert.equal(relay.hub.getCard(newCardId).card.hopCount, 0, 'Human move resets hop_count');
  selectValue(q('[data-card-field="assigneeId"]'), 'atlas');
  await waitUntil(() => text('.drawer-meta').includes('Atlas'), { timeoutMs: 5000 });
  assert.equal(relay.hub.getCard(newCardId).card.assigneeId, 'atlas');

  // Close the drawer and verify a real WebSocket-driven update from another local actor.
  q('[data-action="close-overlay"][data-autofocus]').click();
  await waitUntil(() => !q('.overlay'));
  relay.hub.addComment('forge', newCardId, { contentMd: '来自另一个 Agent 的实时推送' });
  await waitUntil(() => byText('.card', '实时推送'), { timeoutMs: 5000 });
  assert.ok(byText('.card', '实时推送'));

  // Search popover and jump-to-card result.
  const search = q('#search-input');
  setValue(search, '实时推送');
  await waitUntil(() => q('#search-pop') && !q('#search-pop').hidden && Boolean(q('#search-pop .search-result')), { timeoutMs: 5000 });
  assert.ok(q('#search-pop').textContent.includes('DOM 接管测试'));
  q('#search-pop .search-result').click();
  await waitUntil(() => text('#drawer-title') === 'DOM 接管测试' && Boolean(q('.routing-panel')), { timeoutMs: 5000 });
  assert.equal(q('#search-pop').hidden, true);
  q('[data-action="close-overlay"][data-autofocus]').click();
  await waitUntil(() => !q('.overlay'));

  // Access console: agent-specific config, invalid webhook is rejected, manual save works.
  q('[data-action="open-console"]').click();
  await waitUntil(() => Boolean(q('.modal--wide') && q('#console-agent-select')));
  assert.ok(q('.config-block pre').textContent.includes('--agent'));
  assert.ok(q('.config-block pre').textContent.includes('"atlas"'));
  selectValue(q('#console-agent-select'), 'forge');
  await waitUntil(() => q('.config-block pre')?.textContent.includes('"forge"'));
  assert.ok(q('.agent-roster').textContent.includes('Atlas'));

  q('.console-tab[data-tab="automation"]').click();
  await waitUntil(() => Boolean(q('form[data-form="trigger"]')));
  q('[data-action="select-trigger-agent"][data-id="forge"]').click();
  await waitUntil(() => q('form[data-form="trigger"]')?.dataset.agentId === 'forge');
  form = q('form[data-form="trigger"]');
  selectValue(form.querySelector('#trigger-mode'), 'webhook');
  assert.equal(q('[data-mode-section="webhook"]').hidden, false);
  assert.equal(form.elements.enabled.disabled, false);
  setValue(form.querySelector('[name="url"]'), 'http://example.com/not-local');
  form.elements.enabled.checked = true;
  submit(form);
  await waitUntil(() => (q('form[data-form="trigger"] .form-error')?.textContent || '').includes('回环地址'), { timeoutMs: 5000 });
  assert.equal(relay.hub.getTriggerRow('forge').mode, 'manual', 'invalid config was not saved');
  selectValue(form.querySelector('#trigger-mode'), 'manual');
  submit(form);
  await waitUntil(() => q('form[data-form="trigger"]') && !q('form[data-form="trigger"] .form-error').textContent, { timeoutMs: 5000 });
  assert.equal(relay.hub.getTriggerRow('forge').mode, 'manual');
  assert.equal(relay.hub.getTriggerRow('forge').enabled, 0);

  q('.console-tab[data-tab="logs"]').click();
  await waitUntil(() => text('.console-body').includes('还没有触发记录'));
  q('.modal [data-action="close-overlay"]').click();
  await waitUntil(() => !q('.overlay'));

  // Global pause is persisted by the server and reflected in the top bar.
  q('#pause-button').click();
  await waitUntil(() => q('#pause-button').getAttribute('aria-pressed') === 'true', { timeoutMs: 5000 });
  assert.equal(relay.hub.getAutomationPaused(), true);
  q('#pause-button').click();
  await waitUntil(() => q('#pause-button').getAttribute('aria-pressed') === 'false', { timeoutMs: 5000 });
  assert.equal(relay.hub.getAutomationPaused(), false);

  // New board, empty state, switch back, and reset a blocked card through the drawer.
  q('[data-action="open-board-form"]').click();
  await waitUntil(() => Boolean(q('form[data-form="board"]')));
  form = q('form[data-form="board"]');
  setValue(form.querySelector('[name="name"]'), 'DOM 空看板');
  submit(form);
  await waitUntil(() => text('#board-title') === 'DOM 空看板' && qa('.column').length === 5 && qa('.card').length === 0, { timeoutMs: 5000 });
  byText('.board-tab', 'DuskAgentRelay 首发接力').click();
  await waitUntil(() => text('#board-title') === 'DuskAgentRelay 首发接力' && qa('.card').length === 6);

  byText('.card', '验证冷却期熔断').click();
  await waitUntil(() => text('#drawer-title') === '验证冷却期熔断' && Boolean(q('[data-action="reset-card"]')), { timeoutMs: 5000 });
  q('[data-action="reset-card"]').click();
  await waitUntil(() => q('[data-card-field="columnId"]')?.value === 'backlog' && !q('[data-action="reset-card"]'), { timeoutMs: 5000 });
  const blockedId = Number(relay.hub.listCards().find((card) => card.title === '验证冷却期熔断').id);
  assert.equal(relay.hub.getCard(blockedId).card.hopCount, 0);
  assert.ok(relay.hub.getCard(blockedId).comments.at(-1).contentMd.includes('复位'));
  q('[data-action="close-overlay"][data-autofocus]').click();
  await waitUntil(() => !q('.overlay'));
});
