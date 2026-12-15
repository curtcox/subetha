/**
 * A small Markdown renderer for concept files and kit-built pages: headings, paragraphs, lists,
 * fenced code, block quotes, tables, inline code, emphasis and links. Every piece of text is
 * escaped; raw HTML in the source is shown as text, never interpreted. Pure.
 *
 * Kit markers pass through as elements the kit enhances:
 *   <!-- example: dba:example/whoami -->   → <div data-example="dba:example/whoami"></div>
 *   [Grant](dba:concept/grant)             → a link resolved through the manifests (resolve())
 */
import { escapeHtml, safeHref } from './escape.js';
import { slugify, isId } from './ids.js';

/**
 * Render inline Markdown.
 * @param {string} text
 * @param {{ resolve?: (id: string) => string | null }} [options]
 * @returns {string} HTML
 */
export function renderInline(text, options = {}) {
  const out = [];
  const pattern = /(`+)([\s\S]*?[^`])\1(?!`)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_/g;
  let last = 0; let match;
  while ((match = pattern.exec(text))) {
    out.push(escapeHtml(text.slice(last, match.index)));
    if (match[1]) out.push(`<code>${escapeHtml(match[2].trim())}</code>`);
    else if (match[3] !== undefined) {
      const target = match[4];
      if (isId(target)) {
        const href = options.resolve?.(target);
        out.push(`<a href="${escapeHtml(safeHref(href || '#'))}" data-ref="${escapeHtml(target)}">${renderInline(match[3], options)}</a>`);
      } else out.push(`<a href="${escapeHtml(safeHref(options.rewriteHref ? options.rewriteHref(target) : target))}">${renderInline(match[3], options)}</a>`);
    } else if (match[5]) out.push(`<strong>${renderInline(match[5], options)}</strong>`);
    else out.push(`<em>${renderInline(match[6] ?? match[7], options)}</em>`);
    last = pattern.lastIndex;
  }
  out.push(escapeHtml(text.slice(last)));
  return out.join('');
}

const isTableRow = line => /^\s*\|.*\|\s*$/.test(line);
const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());

/**
 * Render a Markdown document.
 * @param {string} source
 * @param {{ resolve?: (id: string) => string | null, headingOffset?: number, rewriteHref?: (href: string) => string }} [options]
 * @returns {{ html: string, headings: { level: number, text: string, id: string }[] }}
 */
export function renderMarkdown(source, options = {}) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const html = []; const headings = []; const used = new Set();
  const offset = options.headingOffset || 0;
  let i = 0;
  const paragraph = [];
  const flush = () => { if (paragraph.length) { html.push(`<p>${renderInline(paragraph.join(' '), options)}</p>`); paragraph.length = 0; } };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const code = []; i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { code.push(lines[i]); i += 1; }
      i += 1;
      html.push(`<pre${fence[1] ? ` data-language="${escapeHtml(fence[1])}"` : ''}><code>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    const marker = /^<!--\s*(example|concept):\s*([^\s]+)\s*-->$/.exec(line.trim());
    if (marker) { flush(); html.push(`<div data-${marker[1]}="${escapeHtml(marker[2])}"></div>`); i += 1; continue; }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(6, heading[1].length + offset);
      let id = slugify(heading[2]); let n = 2;
      while (used.has(id)) id = `${slugify(heading[2])}-${n++}`;
      used.add(id);
      headings.push({ level, text: heading[2].replace(/[`*_]/g, ''), id });
      html.push(`<h${level} id="${id}">${renderInline(heading[2], options)}</h${level}>`);
      i += 1; continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (i < lines.length && lines[i].trim()) {
        const item = /^\s*([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (item) items.push(item[2]); else items[items.length - 1] += ` ${lines[i].trim()}`;
        i += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${items.map(item => `<li>${renderInline(item, options)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (line.startsWith('>')) {
      flush();
      const quote = [];
      while (i < lines.length && lines[i].startsWith('>')) { quote.push(lines[i].replace(/^>\s?/, '')); i += 1; }
      html.push(`<blockquote>${renderMarkdown(quote.join('\n'), options).html}</blockquote>`);
      continue;
    }
    if (isTableRow(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
      flush();
      const head = cells(line); i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) { rows.push(cells(lines[i])); i += 1; }
      html.push(`<table><thead><tr>${head.map(cell => `<th>${renderInline(cell, options)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${renderInline(cell, options)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (!line.trim()) { flush(); i += 1; continue; }
    paragraph.push(line.trim());
    i += 1;
  }
  flush();
  return { html: html.join('\n'), headings };
}
