const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function formatInline(segment) {
  let html = escapeHtml(segment);
  // Links are limited to explicit http(s) URLs. Everything else remains text.
  html = html.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
    let parsed;
    try { parsed = new URL(href); } catch { return whole; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return whole;
    return `<a href="${escapeHtml(parsed.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return html;
}

export function formatInlineMarkdown(text) {
  const source = String(text ?? '');
  const parts = source.split(/(`+[^`\n]*`+)/g);
  return parts.map((part) => {
    const match = part.match(/^(`+)([^`\n]*)`+$/);
    if (match) return `<code>${escapeHtml(match[2])}</code>`;
    return formatInline(part);
  }).join('');
}

/**
 * Small escape-first Markdown renderer. Raw HTML is never interpreted; this is
 * deliberate because card titles and comments come from untrusted MCP callers.
 */
export function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
  const html = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim() === '') { index += 1; continue; }

    if (/^```/.test(line.trim())) {
      const lang = line.trim().slice(3).trim().replace(/[^a-zA-Z0-9_+-]/g, '').slice(0, 24);
      index += 1;
      const code = [];
      while (index < lines.length && !/^```/.test(lines[index].trim())) { code.push(lines[index]); index += 1; }
      if (index < lines.length) index += 1;
      html.push(`<pre><code${lang ? ` class="language-${lang}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }

    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = Math.min(heading[1].length + 1, 5); // card title is the page's h1; markdown starts at h2
      html.push(`<h${level}>${formatInlineMarkdown(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { html.push('<hr>'); index += 1; continue; }

    if (/^\s*>\s?/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) { quote.push(lines[index].replace(/^\s*>\s?/, '')); index += 1; }
      html.push(`<blockquote>${quote.map(formatInlineMarkdown).join('<br>')}</blockquote>`);
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*[-*+]\s+/.test(lines[index])) { items.push(`<li>${formatInlineMarkdown(lines[index].replace(/^\s*[-*+]\s+/, ''))}</li>`); index += 1; }
      html.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (index < lines.length && /^\s*\d+[.)]\s+/.test(lines[index])) { items.push(`<li>${formatInlineMarkdown(lines[index].replace(/^\s*\d+[.)]\s+/, ''))}</li>`); index += 1; }
      html.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    const paragraph = [line];
    index += 1;
    while (index < lines.length && lines[index].trim() !== ''
      && !/^```/.test(lines[index].trim())
      && !/^(#{1,4})\s+/.test(lines[index])
      && !/^\s*([-*+]\s+|\d+[.)]\s+|>)\s?/.test(lines[index])
      && !/^\s*([-*_])\1{2,}\s*$/.test(lines[index])) {
      paragraph.push(lines[index]); index += 1;
    }
    html.push(`<p>${paragraph.map(formatInlineMarkdown).join('<br>')}</p>`);
  }
  return html.join('');
}
