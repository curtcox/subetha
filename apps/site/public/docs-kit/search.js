/**
 * Search over dba-docs search indexes (spec/docs-manifest.md §6): exact ids, codes, paths and
 * commands first, then BM25-like scoring over title, headings, summary and body. Pure, so the
 * same ranking runs in the browser (search-ui.js), in Node tests and in a future MCP tool.
 * Queries never leave the browser.
 */
export const INDEX_FORMAT = 'dba-docs-search/1';
const FIELDS = { title: 4, headings: 2, summary: 2, body: 1 };
const K1 = 1.2; const B = 0.75;

/** Lower-case word tokens (letters, digits, underscore). */
export function tokenize(text) {
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9_]+/g) || [];
}

/** The exact forms a query can match: the trimmed, lower-cased string and its spaces collapsed. */
const exactForm = text => String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Prepare records for searching (once per loaded index).
 * @param {object[]} records index records ({ id, site, kind, title, headings?, summary, body, url, exact?, facets? })
 * @returns {object} a prepared corpus
 */
export function prepare(records) {
  const docs = records.map(record => {
    const fields = {};
    for (const field of Object.keys(FIELDS)) {
      const value = Array.isArray(record[field]) ? record[field].join(' ') : record[field];
      const tokens = tokenize(value);
      const counts = new Map();
      for (const token of tokens) counts.set(token, (counts.get(token) || 0) + 1);
      fields[field] = { counts, length: tokens.length };
    }
    const exact = new Set([record.id, ...(record.exact || [])].map(exactForm));
    return { record, fields, exact };
  });
  const df = new Map(); const avg = {};
  for (const field of Object.keys(FIELDS)) avg[field] = docs.reduce((sum, doc) => sum + doc.fields[field].length, 0) / Math.max(1, docs.length) || 1;
  for (const doc of docs) {
    const seen = new Set();
    for (const field of Object.keys(FIELDS)) for (const token of doc.fields[field].counts.keys()) seen.add(token);
    for (const token of seen) df.set(token, (df.get(token) || 0) + 1);
  }
  return { docs, df, avg, vocabulary: [...df.keys()] };
}

/**
 * Expand query tokens with synonyms ({ "api key": ["token"], cron: ["schedule"] }).
 * @param {string} query
 * @param {Record<string, string[]>} synonyms
 * @returns {string[]}
 */
export function expandQuery(query, synonyms = {}) {
  const lower = exactForm(query);
  const tokens = new Set(tokenize(lower));
  for (const [term, alternatives] of Object.entries(synonyms)) {
    if (!lower.includes(term.toLowerCase())) continue;
    for (const alternative of alternatives) for (const token of tokenize(alternative)) tokens.add(token);
  }
  return [...tokens];
}

/**
 * Search a prepared corpus.
 * @param {object} corpus from prepare()
 * @param {string} query
 * @param {{ limit?: number, synonyms?: object, filter?: (record: object) => boolean }} [options]
 * @returns {{ record: object, score: number }[]} best first
 */
export function search(corpus, query, options = {}) {
  const exact = exactForm(query);
  if (!exact) return [];
  const tokens = expandQuery(query, options.synonyms);
  // The last token also matches as a prefix ("revoc" finds "revocation") while the reader types.
  const last = tokenize(exact).at(-1);
  const prefixed = last && last.length >= 3 ? corpus.vocabulary.filter(word => word.startsWith(last) && word !== last).slice(0, 20) : [];
  const n = corpus.docs.length;
  const results = [];
  for (const doc of corpus.docs) {
    if (options.filter && !options.filter(doc.record)) continue;
    let score = doc.exact.has(exact) ? 1000 : 0;
    for (const [token, weight] of [...tokens.map(token => [token, 1]), ...prefixed.map(token => [token, 0.5])]) {
      const df = corpus.df.get(token);
      if (!df) continue;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const [field, fieldWeight] of Object.entries(FIELDS)) {
        const { counts, length } = doc.fields[field];
        const tf = counts.get(token);
        if (!tf) continue;
        score += weight * fieldWeight * idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * length / corpus.avg[field]));
      }
    }
    if (score > 0) results.push({ record: doc.record, score });
  }
  results.sort((a, b) => b.score - a.score || a.record.title.localeCompare(b.record.title));
  return results.slice(0, options.limit || 50);
}

/**
 * Facet counts over results (site, kind, vendor, language, runnable).
 * @param {{ record: object }[]} results
 * @returns {Record<string, Record<string, number>>}
 */
export function facetCounts(results) {
  const counts = { site: {}, kind: {}, vendor: {}, language: {}, runnable: {} };
  const add = (facet, value) => { counts[facet][value] = (counts[facet][value] || 0) + 1; };
  for (const { record } of results) {
    add('site', record.site); add('kind', record.kind);
    for (const vendor of record.facets?.vendors || []) add('vendor', vendor);
    for (const language of record.facets?.languages || []) add('language', language);
    if (record.facets?.runnable) add('runnable', 'yes');
  }
  return counts;
}
