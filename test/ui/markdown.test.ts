import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../web/src/markdown';

describe('safe chat Markdown renderer', () => {
  it('escapes raw HTML and refuses javascript links', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> <script>alert(1)</script> [bad](javascript:alert(1))');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;img');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain('[bad](javascript:alert(1))');
  });

  it('renders headings, lists, emphasis, inline code and safe http links', () => {
    const html = renderMarkdown('# 结论\n\n- **重点**\n- ~~旧的~~\n\n[文档](https://example.com/docs) 和 \`const x = 1;\`');
    expect(html).toContain('<h2>结论</h2>');
    expect(html).toContain('<strong>重点</strong>');
    expect(html).toContain('<del>旧的</del>');
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('<code>const x = 1;</code>');
  });

  it('highlights fenced code with highlight.js and keeps code escaped', () => {
    const fence = String.fromCharCode(96, 96, 96);
    const html = renderMarkdown(fence + 'js\nconst answer = "<script>";\nconsole.log(answer);\n' + fence);
    expect(html).toContain('class="code-block"');
    expect(html).toContain('language-javascript');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
    const unknown = renderMarkdown(fence + 'madeup\n<b>tag</b>\n' + fence);
    expect(unknown).toContain('&lt;b&gt;tag&lt;/b&gt;');
  });

  it('highlights @mentions outside code', () => {
    const html = renderMarkdown('@Atlas 请看 \`@Atlas\` 和 **@Forge**', ['Atlas', 'Forge']);
    expect(html).toMatch(/<span class="mention-token">@Atlas<\/span>/);
    expect(html).toMatch(/<span class="mention-token">@Forge<\/span>/);
    expect(html).toContain('<code>@Atlas</code>');
  });

  it('preserves query parameters with & in http links without double-escaping', () => {
    const html = renderMarkdown('[搜索](https://example.com/search?a=1&b=2&c=3)');
    expect(html).toContain('href="https://example.com/search?a=1&amp;b=2&amp;c=3"');
    expect(html).not.toContain('&amp;amp;');
  });
});
