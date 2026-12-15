/**
 * Enhances any docs page that loads the kit: ids on headings (the same ones the index builder
 * computes, so search results can link to sections), the search box, link previews for
 * data-ref links, syntax colouring and the example runner where a page has one.
 */
import { slugify } from './ids.js';
import { mountSearch } from './search-ui.js';
import { highlightAll } from './highlight.js';

/** Give every h2/h3 in main an id, exactly as the index builder (html-meta.mjs) does. */
export function headingIds(root = document) {
  const main = root.querySelector('main') || root.body;
  const used = new Set();
  for (const heading of main.querySelectorAll('h2, h3')) {
    if (heading.id) { used.add(heading.id); continue; }
    const base = slugify(heading.textContent.replace(/\s+/g, ' ').trim());
    let id = base; let n = 2;
    while (used.has(id)) id = `${base}-${n++}`;
    used.add(id); heading.id = id;
  }
}

/** Title + summary previews on links to entries, loaded lazily from the search index on first hover. */
export function linkPreviews(root = document) {
  let records = null;
  const lookup = async () => {
    if (!records) records = import('./search-ui.js').then(m => m.loadIndex('')).then(index => new Map(index.records.map(record => [record.id, record]))).catch(() => new Map());
    return records;
  };
  const show = async event => {
    const link = event.target.closest?.('a[data-ref]');
    if (!link || link.title) return;
    const record = (await lookup()).get(link.dataset.ref);
    if (record) link.title = `${record.title} — ${record.summary}`;
  };
  root.addEventListener('mouseover', show);
  root.addEventListener('focusin', show);
}

/**
 * Run every enhancement. Pages call this once (the site's docs script imports it).
 * @param {{ search?: boolean, siblings?: boolean }} [options]
 */
export async function enhance(options = {}) {
  headingIds();
  linkPreviews();
  highlightAll();
  const main = document.querySelector('main');
  if (options.search !== false && main) {
    let host = document.querySelector('[data-docs-search]');
    if (!host) { host = document.createElement('div'); host.dataset.docsSearch = ''; (main.querySelector('h1') || main.firstElementChild)?.after(host); }
    mountSearch(host, { siblings: options.siblings });
  }
  const runner = document.querySelector('.docs-runner[data-bundle]');
  if (runner) (await import('./example-ui.js')).mountExample(runner, options);
}
