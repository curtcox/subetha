/**
 * Publishing a site's docs (spec/docs-manifest.md §1, §4.1, §6): reading hand-written HTML pages,
 * sharding, and the dba-docs/1 manifest and dba-docs-search/1 index files. Pure, with no Node
 * APIs, so it ships in the released kit: DBA's builder (node/build.mjs) and the siblings' own
 * generators (which vendor a release) produce the same formats from the same code.
 */
import { slugify, slugOf } from './ids.js';
import { FORMAT, manifestProblems } from './manifest.js';
import { INDEX_FORMAT } from './search.js';

/** Generated files stay under the 64 KiB data and markup limits with room to spare. */
export const SHARD_BYTES = 60 * 1024;
const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * Split records into shards whose wrapped JSON stays at most `max` bytes.
 * @param {object[]} records
 * @param {(items: object[]) => object} wrap the document one shard becomes
 * @param {number} [max]
 * @returns {object[][]}
 */
export function shard(records, wrap, max = SHARD_BYTES) {
  const shards = []; let current = [];
  for (const record of records) {
    current.push(record);
    if (current.length > 1 && jsonBytes(wrap(current)) > max) { current.pop(); shards.push(current); current = [record]; }
  }
  if (current.length) shards.push(current);
  return shards;
}

/** Drop the build-only fields (those starting with _) from an entry. */
export function publicEntry(entry) {
  return Object.fromEntries(Object.entries(entry).filter(([key]) => !key.startsWith('_')));
}

/** The first sentence of a description, at most 300 characters. */
export function firstSentence(text) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  const end = clean.search(/[.!?](\s|$)/);
  const sentence = end > 0 ? clean.slice(0, end + 1) : clean;
  return sentence.length > 300 ? `${sentence.slice(0, 297)}…` : sentence;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', micro: 'µ', times: '×' };

/** Decode the few named entities pages use, and numeric ones. */
export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (whole, name) => {
    if (name[0] === '#') return String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Visible text of an HTML fragment, whitespace collapsed. */
export function htmlText(html) {
  return decodeEntities(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * A hand-written page's metadata (§4.1): its dba-docs block, title, description, h2/h3 sections
 * with their text, and the data-concept / data-op / data-example / data-ref references.
 * @param {string} html
 * @param {string} name file name for error messages
 * @returns {{ meta: object | null, title: string, description: string, sections: { id: string, title: string, text: string }[], refs: string[], text: string }}
 */
export function readHtmlPage(html, name) {
  const block = /<script type="application\/json" id="dba-docs">([\s\S]*?)<\/script>/.exec(html);
  let meta = null;
  if (block) {
    try { meta = JSON.parse(block[1]); } catch (error) { throw new Error(`${name}: the dba-docs block is not JSON (${error.message})`); }
  }
  const title = htmlText(/<title>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').replace(/\s+[—-]\s+[^—-]+$/, '');
  const description = decodeEntities(/<meta name="description" content="([^"]*)"/i.exec(html)?.[1] || '');
  const main = /<main[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1] || html;
  const refs = [...main.matchAll(/data-(?:concept|op|example|ref)="([^"]+)"/g)].map(match => decodeEntities(match[1]));
  // Sections: the text between one h2/h3 and the next. A heading without an id gets the slug the
  // kit's page script gives it at run time (enhance.js), so search results can link to it.
  const sections = []; const used = new Set();
  for (const part of main.split(/(?=<h[23][\s>])/i)) {
    const heading = /^<h[23]([^>]*)>([\s\S]*?)<\/h[23]>/i.exec(part);
    if (!heading) continue;
    const headingTitle = htmlText(heading[2]);
    let id = /\sid="([^"]+)"/.exec(heading[1])?.[1];
    if (!id) { id = slugify(headingTitle); let n = 2; while (used.has(id)) id = `${slugify(headingTitle)}-${n++}`; }
    used.add(id);
    sections.push({ id, title: headingTitle, text: htmlText(part.slice(heading[0].length)) });
  }
  return { meta, title, description, sections, refs, text: htmlText(main) };
}

/** The exact tokens a search can land on for an entry: ids, codes, paths, commands. */
export function exactTokens(entry) {
  const slug = slugOf(entry.id);
  if (entry.kind === 'operation') return [slug, `${entry.method} ${entry.path}`, entry.path];
  if (entry.kind === 'cli') return [slug, `${entry._cli || 'dba'} ${slug}`];
  if (['error', 'tool', 'price'].includes(entry.kind)) return [slug];
  return [];
}

export const trimText = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);

/**
 * Search records for one entry (§6): the entry itself, plus one per section of its page.
 * @param {object} entry
 * @param {{ page?: { sections: object[], text: string }, headings?: string[], body?: string }} [source]
 * @returns {object[]}
 */
export function entryRecords(entry, source = {}) {
  const { page } = source;
  const exact = exactTokens(entry);
  const records = [{
    id: entry.id, site: entry.site, kind: entry.kind, title: entry.title, summary: entry.summary, url: entry.url,
    ...(page ? { headings: page.sections.map(section => section.title), body: trimText(page.text, 600) } : source.headings ? { headings: source.headings, body: trimText(source.body || '', 600) } : {}),
    ...(exact.length ? { exact } : {}),
    ...(entry.facets ? { facets: entry.facets } : {}), ...(entry.status !== 'stable' ? { status: entry.status } : {})
  }];
  if (page) for (const section of page.sections) records.push({ id: `${entry.id}#${section.id}`, site: entry.site, kind: 'section', title: `${entry.title}: ${section.title}`, summary: trimText(section.text, 200), url: `${entry.url}#${section.id}`, body: trimText(section.text, 400) });
  return records;
}

/**
 * The manifest files (§1): `manifest.json`, sharded by kind and then by size when the whole would
 * pass SHARD_BYTES. Names are relative to the site's /docs/.
 * @param {{ site: string, origin: string, generatedBy: string }} head
 * @param {object[]} entries
 * @returns {{ files: Map<string, string>, manifest: object, problems: string[] }}
 */
export function manifestFiles({ site, origin, generatedBy }, entries) {
  const files = new Map();
  const published = entries.map(publicEntry).sort((a, b) => a.id.localeCompare(b.id));
  const head = { format: FORMAT, site, origin, generated_by: generatedBy };
  const whole = { ...head, entries: published };
  const problems = manifestProblems(whole);
  if (jsonBytes(whole) <= SHARD_BYTES) files.set('manifest.json', `${JSON.stringify(whole)}\n`);
  else {
    const shardPaths = [];
    const byKind = new Map();
    for (const entry of published) { if (!byKind.has(entry.kind)) byKind.set(entry.kind, []); byKind.get(entry.kind).push(entry); }
    for (const [kind, list] of byKind) {
      const parts = shard(list, items => ({ ...head, entries: items }));
      parts.forEach((items, index) => {
        const name = `manifest-${kind}${parts.length > 1 ? `-${index + 1}` : ''}.json`;
        shardPaths.push(`/docs/${name}`);
        files.set(name, `${JSON.stringify({ ...head, entries: items })}\n`);
      });
    }
    files.set('manifest.json', `${JSON.stringify({ ...head, shards: shardPaths })}\n`);
  }
  return { files, manifest: whole, problems };
}

/**
 * The search index files (§6): `search-index.json`, sharded by size. Names are relative to /docs/.
 * @param {{ site: string, origin: string, siblings?: string[], synonyms?: object }} head
 * @param {object[]} records
 * @returns {Map<string, string>}
 */
export function searchIndexFiles({ site, origin, siblings = [], synonyms = {} }, records) {
  const files = new Map();
  const head = { format: INDEX_FORMAT, site, origin, siblings, synonyms };
  const parts = shard(records, items => ({ ...head, records: items }));
  if (parts.length <= 1) files.set('search-index.json', `${JSON.stringify({ ...head, records })}\n`);
  else {
    parts.forEach((items, index) => files.set(`search-index-${index + 1}.json`, `${JSON.stringify({ ...head, records: items })}\n`));
    files.set('search-index.json', `${JSON.stringify({ ...head, shards: parts.map((_, index) => `/docs/search-index-${index + 1}.json`) })}\n`);
  }
  return files;
}
