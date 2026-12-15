/**
 * The kit's search box (todo/interactive_docs.md §6.3): loads this site's search index, then the
 * sibling sites' indexes in the background (their origins come from the index's `siblings`), and
 * ranks locally with search.js. The query never leaves the browser. `/` focuses the box.
 */
import { prepare, search, facetCounts } from './search.js';
import { escapeHtml, safeHref } from './escape.js';

const SITE_NAMES = { dba: 'devicebasedauth.org', hashbin: 'hashbin.org', cronly: 'cronly', subetha: 'subetha', x: 'Recipes', vendor: 'Vendors' };
const KIND_NAMES = { operation: 'API', concept: 'Concept', guide: 'Guide', example: 'Example', error: 'Error code', price: 'Price', tool: 'MCP tool', cli: 'CLI', vendor: 'Vendor', section: 'Section' };

/**
 * Load an index (following shards). Records keep the origin so links work across sites.
 * @param {string} origin '' for this site
 * @param {typeof fetch} [fetcher]
 * @returns {Promise<{ records: object[], synonyms: object, siblings: string[] }>}
 */
export async function loadIndex(origin, fetcher = fetch) {
  const get = async path => { const response = await fetcher(`${origin}${path}`, { credentials: 'omit' }); if (!response.ok) throw new Error(`${path}: ${response.status}`); return response.json(); };
  const head = await get('/docs/search-index.json');
  const parts = head.shards ? await Promise.all(head.shards.map(get)) : [head];
  const base = origin || '';
  const records = parts.flatMap(part => part.records || []).map(record => ({ ...record, href: /^https:/.test(record.url) ? record.url : base + record.url }));
  return { records, synonyms: head.synonyms || {}, siblings: head.siblings || [] };
}

/**
 * Mount the search box.
 * @param {HTMLElement} host element to render into
 * @param {{ fetcher?: typeof fetch, siblings?: boolean }} [options]
 */
export function mountSearch(host, options = {}) {
  host.classList.add('docs-search');
  host.innerHTML = `<form role="search" class="docs-search-form"><label class="visually-hidden" for="docs-search-q">Search the docs</label><input id="docs-search-q" type="search" placeholder="Search docs, operations, error codes… (press /)" autocomplete="off" spellcheck="false"><span class="docs-search-status muted" aria-live="polite"></span></form><div class="docs-search-facets" hidden></div><div class="docs-search-results" hidden></div>`;
  const input = host.querySelector('input');
  const status = host.querySelector('.docs-search-status');
  const resultsEl = host.querySelector('.docs-search-results');
  const facetsEl = host.querySelector('.docs-search-facets');
  let records = []; let synonyms = {}; let corpus = null; const filters = {};
  let loading = null;
  const load = () => loading ||= loadIndex('', options.fetcher).then(local => {
    records = local.records; synonyms = local.synonyms; corpus = prepare(records); render();
    if (options.siblings === false) return;
    for (const origin of local.siblings) loadIndex(origin, options.fetcher).then(other => { records = [...records, ...other.records]; corpus = prepare(records); render(); }, () => {});
  }, error => { status.textContent = `Search is unavailable (${error.message}).`; });
  const matches = record => Object.entries(filters).every(([facet, value]) => !value || (facet === 'site' ? record.site === value : facet === 'kind' ? record.kind === value : facet === 'vendor' ? record.facets?.vendors?.includes(value) : facet === 'language' ? record.facets?.languages?.includes(value) : facet === 'runnable' ? Boolean(record.facets?.runnable) : true));
  function render() {
    const query = input.value;
    if (!query.trim()) { resultsEl.hidden = true; facetsEl.hidden = true; status.textContent = ''; return; }
    if (!corpus) { status.textContent = 'Loading…'; return; }
    const all = search(corpus, query, { synonyms, limit: 200 });
    const shown = all.filter(({ record }) => matches(record)).slice(0, 40);
    status.textContent = `${shown.length} of ${all.length} result${all.length === 1 ? '' : 's'}`;
    const counts = facetCounts(all);
    facetsEl.hidden = false;
    facetsEl.innerHTML = Object.entries(counts).filter(([, values]) => Object.keys(values).length > 1 || filters[Object.keys(values)[0]]).map(([facet, values]) => `<label>${escapeHtml(facet)} <select data-facet="${facet}"><option value="">all</option>${Object.entries(values).map(([value, count]) => `<option value="${escapeHtml(value)}"${filters[facet] === value ? ' selected' : ''}>${escapeHtml((facet === 'site' ? SITE_NAMES[value] : facet === 'kind' ? KIND_NAMES[value] : null) || value)} (${count})</option>`).join('')}</select></label>`).join('');
    const bySite = new Map();
    for (const result of shown) { const site = result.record.site; if (!bySite.has(site)) bySite.set(site, []); bySite.get(site).push(result); }
    resultsEl.hidden = false;
    resultsEl.innerHTML = shown.length ? [...bySite].map(([site, list]) => `<section><h2>${escapeHtml(SITE_NAMES[site] || site)}</h2><ol>${list.map(({ record }) => `<li><a href="${escapeHtml(safeHref(record.href))}"><span class="docs-kind">${escapeHtml(KIND_NAMES[record.kind] || record.kind)}</span> ${escapeHtml(record.title)}</a>${record.status === 'not_live' ? ' <span class="muted">(not live)</span>' : ''}<br><span class="muted">${escapeHtml(record.summary || '')}</span></li>`).join('')}</ol></section>`).join('') : '<p>No results. Try fewer words, an error code or an operation path.</p>';
  }
  input.addEventListener('focus', load);
  input.addEventListener('input', () => { load(); render(); });
  facetsEl.addEventListener('change', event => { const select = event.target.closest('select[data-facet]'); if (select) { filters[select.dataset.facet] = select.value; render(); } });
  host.querySelector('form').addEventListener('submit', event => { event.preventDefault(); const first = resultsEl.querySelector('a'); if (first) location.href = first.href; });
  document.addEventListener('keydown', event => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    event.preventDefault(); input.focus();
  });
  return { input, load, render };
}
