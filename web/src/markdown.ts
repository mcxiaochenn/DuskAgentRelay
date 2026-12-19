import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import http from 'highlight.js/lib/languages/http';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdownLang from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('http', http);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const ALIASES: Record<string, string> = { sh: 'bash', shell: 'bash', zsh: 'bash', ps1: 'powershell', pwsh: 'powershell', ts: 'typescript', js: 'javascript', mjs: 'javascript', md: 'markdown', html: 'xml', svg: 'xml' };

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
}

function highlightCode(code: string, rawLang: string): string {
  const requested = rawLang.trim().toLowerCase().slice(0, 24);
  const language = ALIASES[requested] || requested;
  if (language && hljs.getLanguage(language)) {
    try { return hljs.highlight(code, { language, ignoreIllegals: true }).value; } catch { /* fall through to escaped text */ }
  }
  return escapeHtml(code);
}

function formatInline(segment: string, mentionNames: string[]): string {
  let html = escapeHtml(segment);
  // Mentions are highlighted in one pass before links are introduced so only visible text is touched.
  const names = mentionNames.filter((name) => name.length > 0).map(escapeRegExp).sort((a, b) => b.length - a.length);
  const token = (names.length > 0 ? '(?:' + names.join('|') + '|' : '(?:') + '[A-Za-z0-9_][A-Za-z0-9_-]{0,31})';
  const mentionPattern = new RegExp('(^|[\\s(（[【,，:：;；>*])@(' + token + ')(?![A-Za-z0-9_-])', 'gi');
  html = html.replace(mentionPattern, '$1<span class="mention-token">@$2</span>');
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
    let parsed: URL;
    const rawHref = String(href).replaceAll('&amp;', '&');
    try { parsed = new URL(rawHref); } catch { return whole; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return whole;
    return '<a href="' + escapeHtml(parsed.href) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return html;
}

export function formatInlineMarkdown(text: string, mentionNames: string[] = []): string {
  const source = String(text ?? '');
  const parts = source.split(/(`+[^`\n]*`+)/g);
  return parts.map((part) => {
    const match = part.match(/^(`+)([^`\n]*)`+$/);
    if (match) return '<code>' + escapeHtml(match[2] ?? '') + '</code>';
    return formatInline(part, mentionNames);
  }).join('');
}

/**
 * Escape-first Markdown renderer. Raw HTML is never interpreted. Fenced code is
 * highlighted with highlight.js; only explicit http(s) links become anchors.
 */
export function renderMarkdown(markdown: string, mentionNames: string[] = []): string {
  const lines = String(markdown ?? '').replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const html: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') { index += 1; continue; }

    if (/^\s*```/.test(line)) {
      const rawLang = line.trim().slice(3).trim().replace(/[^a-zA-Z0-9_+-]/g, '').slice(0, 24);
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !/^\s*```/.test(lines[index] ?? '')) { code.push(lines[index] ?? ''); index += 1; }
      if (index < lines.length) index += 1;
      const language = ALIASES[rawLang.toLowerCase()] || rawLang.toLowerCase();
      html.push('<pre class="code-block"><div class="code-lang">' + escapeHtml(language || 'text') + '</div><code class="hljs' + (language ? ' language-' + escapeHtml(language) : '') + '">' + highlightCode(code.join('\n'), rawLang) + '</code></pre>');
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = Math.min((heading[1]?.length ?? 1) + 1, 5);
      html.push('<h' + level + '>' + formatInlineMarkdown(heading[2] ?? '', mentionNames) + '</h' + level + '>');
      index += 1;
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { html.push('<hr>'); index += 1; continue; }

    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? '')) { quote.push((lines[index] ?? '').replace(/^\s*>\s?/, '')); index += 1; }
      html.push('<blockquote>' + quote.map((item) => formatInlineMarkdown(item, mentionNames)).join('<br>') + '</blockquote>');
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index] ?? '')) { items.push('<li>' + formatInlineMarkdown((lines[index] ?? '').replace(/^\s*[-*+]\s+/, ''), mentionNames) + '</li>'); index += 1; }
      html.push('<ul>' + items.join('') + '</ul>');
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index] ?? '')) { items.push('<li>' + formatInlineMarkdown((lines[index] ?? '').replace(/^\s*\d+[.)]\s+/, ''), mentionNames) + '</li>'); index += 1; }
      html.push('<ol>' + items.join('') + '</ol>');
      continue;
    }

    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length && (lines[index] ?? '').trim() !== ''
      && !/^\s*```/.test(lines[index] ?? '')
      && !/^(#{1,4})\s+/.test(lines[index] ?? '')
      && !/^\s*([-*+]\s+|\d+[.)]\s+|>)\s?/.test(lines[index] ?? '')
      && !/^\s*([-*_])\1{2,}\s*$/.test(lines[index] ?? '')) {
      paragraph.push(lines[index] ?? ''); index += 1;
    }
    html.push('<p>' + paragraph.map((item) => formatInlineMarkdown(item, mentionNames)).join('<br>') + '</p>');
  }
  return html.join('');
}
