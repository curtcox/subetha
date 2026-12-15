/**
 * Kit-built pages besides the API reference: concept pages (docs/concepts/*.md) and list pages
 * (errors, prices, MCP tools, CLI commands), one anchor per entry.
 */
import { escapeHtml, safeHref } from '../escape.js';
import { renderMarkdown } from '../markdown.js';
import { linkItem } from './reference.mjs';
import { slugOf } from '../ids.js';

const LINK_TITLES = { uses: 'Uses', explains: 'Explains', see_also: 'See also', requires: 'Requires' };

/** A "Related" block: typed links, then the generated reverse links split into examples and the rest. */
export function relatedHtml(entry, context, { heading = 'h2' } = {}) {
  const parts = [];
  for (const [type, title] of Object.entries(LINK_TITLES)) {
    const ids = entry.links?.[type] || [];
    if (ids.length) parts.push(`<${heading}>${title}</${heading}><ul>${ids.map(id => linkItem(id, context)).join('')}</ul>`);
  }
  const usedBy = entry.links?.used_by || [];
  const examples = usedBy.filter(id => id.includes(':example/'));
  const others = usedBy.filter(id => !id.includes(':example/'));
  parts.push(`<${heading}>Examples using this</${heading}>${examples.length ? `<ul>${examples.map(id => linkItem(id, context)).join('')}</ul>` : '<p class="muted">None yet.</p>'}`);
  if (others.length) parts.push(`<${heading}>Used by</${heading}><ul>${others.map(id => linkItem(id, context)).join('')}</ul>`);
  return parts.join('\n');
}

/**
 * A concept page body.
 * @param {object} entry the concept entry (with _render.body: Markdown)
 * @param {object} context { resolve, url, specUrl? }
 * @returns {{ body: string, headings: object[] }}
 */
export function conceptPage(entry, context) {
  const rendered = renderMarkdown(entry._render.body, { resolve: id => context.url(id), headingOffset: 1, rewriteHref: context.rewriteHref });
  const parts = [`<p class="lead">${escapeHtml(entry.summary)}</p>`];
  if (entry.status === 'not_live') parts.push('<p class="notice">This feature has not passed its live check on production yet.</p>');
  parts.push(rendered.html);
  if (entry._render.spec) parts.push(`<p>Rules: <a href="${escapeHtml(safeHref(context.specUrl ? context.specUrl(entry._render.spec) : entry._render.spec))}">${escapeHtml(entry._render.spec)}</a></p>`);
  parts.push(relatedHtml(entry, context));
  return { body: parts.join('\n'), headings: rendered.headings };
}

/** Details shown under a list-page entry, by kind. */
function details(entry) {
  if (entry.kind === 'error') return `<p>HTTP ${escapeHtml(entry.http_status)}. Body <code>{"error": "…", "code": "${escapeHtml(slugOf(entry.id))}"}</code>.</p>${entry._render?.hint ? `<p>${escapeHtml(entry._render.hint)}</p>` : ''}`;
  if (entry.kind === 'price') return `<p><strong>${entry.microdollars} µ$</strong> ($${(entry.microdollars / 1e6).toFixed(6)}).</p>`;
  if (entry.kind === 'tool') return entry._render?.annotations ? `<p>${entry._render.annotations.readOnlyHint ? 'Read-only.' : 'Changes state.'}${entry._render.annotations.destructiveHint ? ' Destructive.' : ''}</p>` : '';
  if (entry.kind === 'cli') return entry._render?.usage ? `<pre data-language="sh"><code>${escapeHtml(entry._render.usage)}</code></pre>` : '';
  return '';
}

/**
 * One entry's section on a list page, anchored by its slug.
 * @param {object} entry
 * @param {object} context
 * @returns {string} HTML
 */
export function listSection(entry, context) {
  const anchor = slugOf(entry.id);
  const link = id => `<a href="${escapeHtml(safeHref(context.url(id) || '#'))}" data-ref="${escapeHtml(id)}">${escapeHtml(context.resolve(id)?.title || id)}</a>`;
  const related = [...(entry.links?.uses || []), ...(entry.links?.see_also || [])];
  const used = entry.links?.used_by || [];
  return `<section id="${escapeHtml(anchor)}" data-ref="${escapeHtml(entry.id)}"><h2><code>${escapeHtml(anchor)}</code></h2><p>${escapeHtml(entry.summary)}</p>${details(entry)}${related.length ? `<p>Related: ${related.map(link).join(', ')}</p>` : ''}${used.length ? `<p>Used by: ${used.map(link).join(', ')}</p>` : ''}</section>`;
}

/** A table of contents for a list page. */
export function listToc(entries) {
  return `<nav class="docs-toc" aria-label="Entries"><ul>${entries.map(entry => `<li><a href="#${escapeHtml(slugOf(entry.id))}"><code>${escapeHtml(slugOf(entry.id))}</code></a></li>`).join('')}</ul></nav>`;
}
