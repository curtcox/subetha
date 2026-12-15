/**
 * The generated API reference (todo/interactive_docs.md §6.1): operation entries from a site's
 * OpenAPI document and route metadata, and one page per group with one anchor per operation.
 */
import { escapeHtml, safeHref } from '../escape.js';
import { makeId, slugOf } from '../ids.js';

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * Operation entries from an OpenAPI document.
 * @param {object} spec OpenAPI 3.x
 * @param {{ site: string, group: (path: string, op: object) => string, priceOf?: (op: object) => { id: string, microdollars: number } | null, status?: (op: object) => string, links?: (op: object, path: string, method: string) => object }} options
 * @returns {object[]} operation entries (with `group`, `operation` and `pathTemplate` kept for rendering; strip with publicEntry())
 */
export function operationEntries(spec, options) {
  const entries = [];
  for (const [path, methods] of Object.entries(spec.paths || {})) {
    for (const method of METHODS) {
      const op = methods[method];
      if (!op?.operationId) continue;
      const group = options.group(path, op);
      const price = options.priceOf?.(op) || null;
      const links = options.links?.(op, path, method) || {};
      if (price) (links.uses ||= []).push(price.id);
      entries.push({
        id: makeId(options.site, 'operation', op.operationId), kind: 'operation', site: options.site,
        title: `${method.toUpperCase()} ${path}`, summary: firstSentence(op.summary || op.description || op.operationId),
        url: `/docs/api/${group}.html#${op.operationId}`, status: options.status?.(op) || 'stable',
        method: method.toUpperCase(), path, access: String(op['x-access'] || (op.security?.length === 0 ? 'public' : 'authenticated')),
        billable: price ? price.id : null, links,
        facets: { runnable: true },
        _render: { group, op, price }
      });
    }
  }
  return entries;
}

import { firstSentence, publicEntry } from '../publish.js';

export { firstSentence, publicEntry };

function resolveRef(spec, value) {
  let current = value; let depth = 0;
  while (current?.$ref && depth++ < 8) {
    const parts = current.$ref.replace(/^#\//, '').split('/');
    current = parts.reduce((node, part) => node?.[part], spec);
  }
  return current;
}

function schemaText(spec, schema) {
  const seen = new Set();
  const expand = value => {
    if (Array.isArray(value)) return value.map(expand);
    if (!value || typeof value !== 'object') return value;
    if (value.$ref) {
      if (seen.has(value.$ref)) return { $ref: value.$ref };
      seen.add(value.$ref);
      const resolved = expand(resolveRef(spec, value));
      seen.delete(value.$ref);
      return resolved;
    }
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, expand(inner)]));
  };
  return JSON.stringify(expand(schema), null, 1);
}

const ACCESS = {
  public: 'Public: no sign-in.', session: 'Dashboard session or the dashboard device only; API keys are refused.',
  device: 'A device credential with a DPoP proof.', authenticated: 'Any sign-in: session, API key or device credential.'
};

/**
 * Render one operation's section.
 * @param {object} spec
 * @param {object} entry an operation entry from operationEntries()
 * @param {{ resolve: (id: string) => object | undefined, url: (id: string) => string | null, errorsFor?: (entry: object) => object[], tryIt?: (entry: object) => string | null }} context
 * @returns {string} HTML
 */
export function renderOperation(spec, entry, context) {
  const { op, price } = entry._render;
  const parts = [`<section class="docs-op" id="${escapeHtml(op.operationId)}" data-op="${escapeHtml(entry.id)}">`];
  parts.push(`<h2><span class="docs-method docs-method-${entry.method.toLowerCase()}">${entry.method}</span> <code>${escapeHtml(entry.path)}</code></h2>`);
  parts.push(`<p>${escapeHtml(op.summary || '')}</p>`);
  if (op.description) parts.push(`<p>${escapeHtml(op.description).replace(/`([^`]+)`/g, '<code>$1</code>')}</p>`);
  const facts = [];
  facts.push(`<dt>Access</dt><dd>${escapeHtml(ACCESS[entry.access] || `Scope ${entry.access} (API key), a session, or a device credential with dba:${entry.access}.`)}</dd>`);
  if (price) facts.push(`<dt>Price</dt><dd><a href="${escapeHtml(safeHref(context.url(price.id) || '#'))}">${price.microdollars} µ$</a> (<code>${escapeHtml(slugOf(price.id))}</code>); <code>?dry_run=1</code> quotes it free</dd>`);
  else facts.push('<dt>Price</dt><dd>Free</dd>');
  facts.push(`<dt>ID</dt><dd><code>${escapeHtml(op.operationId)}</code></dd>`);
  parts.push(`<dl class="docs-facts">${facts.join('')}</dl>`);
  const params = (op.parameters || []).map(param => resolveRef(spec, param)).filter(Boolean);
  if (params.length) {
    parts.push('<h3>Parameters</h3><table><thead><tr><th>Name</th><th>In</th><th>Required</th><th>Description</th></tr></thead><tbody>');
    for (const param of params) parts.push(`<tr><td><code>${escapeHtml(param.name)}</code></td><td>${escapeHtml(param.in)}</td><td>${param.required ? 'yes' : 'no'}</td><td>${escapeHtml(param.description || (param.schema?.enum ? `One of ${param.schema.enum.join(', ')}` : param.schema?.type || ''))}</td></tr>`);
    parts.push('</tbody></table>');
  }
  const body = op.requestBody?.content?.['application/json']?.schema;
  if (body) parts.push(`<h3>Request body</h3><pre data-language="json"><code>${escapeHtml(schemaText(spec, body))}</code></pre>`);
  const errors = context.errorsFor?.(entry) || [];
  const statuses = Object.keys(op.responses || {}).filter(status => status !== '200');
  if (statuses.length || errors.length) {
    parts.push('<h3>Errors</h3>');
    if (statuses.length) parts.push(`<p>HTTP ${statuses.map(escapeHtml).join(', ')}, each with a JSON body <code>{ error, code }</code>.</p>`);
    if (errors.length) parts.push(`<ul class="docs-errors">${errors.map(error => `<li><a href="${escapeHtml(safeHref(context.url(error.id) || '#'))}" data-ref="${escapeHtml(error.id)}"><code>${escapeHtml(slugOf(error.id))}</code></a> ${escapeHtml(error.http_status)}: ${escapeHtml(error.summary)}</li>`).join('')}</ul>`);
  }
  const examples = (entry.links?.used_by || []).filter(id => id.includes(':example/'));
  parts.push('<h3>Examples using this</h3>');
  parts.push(examples.length ? `<ul>${examples.map(id => linkItem(id, context)).join('')}</ul>` : '<p class="muted">None yet.</p>');
  const tryIt = context.tryIt?.(entry);
  if (tryIt) parts.push(`<p><a class="button secondary small" href="${escapeHtml(safeHref(tryIt))}">Try it</a></p>`);
  parts.push('</section>');
  return parts.join('\n');
}

/** A list item linking an entry by id. */
export function linkItem(id, context) {
  const target = context.resolve(id);
  const title = target?.title || id;
  return `<li><a href="${escapeHtml(safeHref(context.url(id) || '#'))}" data-ref="${escapeHtml(id)}">${escapeHtml(title)}</a>${target?.summary ? ` — ${escapeHtml(target.summary)}` : ''}</li>`;
}

/**
 * Render every group page's body.
 * @param {object} spec
 * @param {object[]} entries operation entries
 * @param {{ groups: Record<string, { title: string, summary: string }> }} options
 * @param {object} context as for renderOperation
 * @returns {Map<string, { title: string, summary: string, body: string }>} group → page parts
 */
export function renderReference(spec, entries, options, context) {
  const byGroup = new Map();
  for (const entry of entries) {
    if (!byGroup.has(entry._render.group)) byGroup.set(entry._render.group, []);
    byGroup.get(entry._render.group).push(entry);
  }
  const pages = new Map();
  for (const [group, list] of byGroup) {
    const meta = options.groups[group] || { title: group, summary: `Operations under ${group}.` };
    const toc = `<nav class="docs-toc" aria-label="Operations"><ul>${list.map(entry => `<li><a href="#${escapeHtml(entry._render.op.operationId)}"><code>${escapeHtml(entry.title)}</code></a></li>`).join('')}</ul></nav>`;
    pages.set(group, { title: meta.title, summary: meta.summary, body: `${toc}\n${list.map(entry => renderOperation(spec, entry, context)).join('\n')}` });
  }
  return pages;
}
