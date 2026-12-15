/**
 * The dba-docs/1 manifest (spec/docs-manifest.md): validation, reverse links and resolving IDs
 * across the four sites' manifests. Pure: used by the Node build scripts and in the browser.
 */
import { parseId, publisherOf, LINK_TYPES, STATUSES, SITES } from './ids.js';

export const FORMAT = 'dba-docs/1';
const KIND_FIELDS = {
  operation: { method: 'string', path: 'string', access: 'string' },
  error: { http_status: 'number' },
  price: { microdollars: 'number' }
};
const FACETS = { vendors: 'array', languages: 'array', runnable: 'boolean' };

const type = value => Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;

/**
 * Check one entry. Returns a list of problems (empty when it is valid).
 * @param {object} entry
 * @param {string} site the publishing site
 * @returns {string[]}
 */
export function entryProblems(entry, site) {
  const problems = [];
  if (type(entry) !== 'object') return ['entry is not an object'];
  const id = entry.id;
  const parsed = parseId(id);
  const at = typeof id === 'string' ? id : '(no id)';
  if (!parsed) return [`${at}: malformed id`];
  if (publisherOf(id) !== site) problems.push(`${at}: published by ${site}, but its id belongs to ${publisherOf(id)}`);
  if (entry.kind !== parsed.kind) problems.push(`${at}: kind ${entry.kind} does not match its id (${parsed.kind})`);
  if (entry.site !== parsed.site) problems.push(`${at}: site ${entry.site} does not match its id (${parsed.site})`);
  for (const field of ['title', 'summary', 'url']) if (typeof entry[field] !== 'string' || !entry[field].trim()) problems.push(`${at}: ${field} is required`);
  if (typeof entry.summary === 'string' && entry.summary.length > 300) problems.push(`${at}: summary is longer than 300 characters`);
  if (typeof entry.url === 'string' && !/^(\/|https:\/\/)/.test(entry.url)) problems.push(`${at}: url must be a path or an https URL`);
  if (!STATUSES.includes(entry.status)) problems.push(`${at}: status must be one of ${STATUSES.join(', ')}`);
  if (entry.links !== undefined) {
    if (type(entry.links) !== 'object') problems.push(`${at}: links must be an object`);
    else for (const [name, targets] of Object.entries(entry.links)) {
      if (!LINK_TYPES.includes(name) && name !== 'used_by') problems.push(`${at}: unknown link type ${name}`);
      else if (!Array.isArray(targets) || targets.some(target => !parseId(target))) problems.push(`${at}: links.${name} must be a list of ids`);
    }
  }
  for (const [field, kind] of Object.entries(KIND_FIELDS[parsed.kind] || {})) if (type(entry[field]) !== kind) problems.push(`${at}: ${field} (${kind}) is required for a ${parsed.kind}`);
  if (entry.facets !== undefined) {
    if (type(entry.facets) !== 'object') problems.push(`${at}: facets must be an object`);
    else for (const [name, value] of Object.entries(entry.facets)) {
      if (!FACETS[name]) problems.push(`${at}: unknown facet ${name}`);
      else if (type(value) !== FACETS[name]) problems.push(`${at}: facet ${name} must be ${FACETS[name]}`);
    }
  }
  return problems;
}

/**
 * Check a whole manifest (or one shard of one). Returns a list of problems.
 * @param {object} manifest
 * @returns {string[]}
 */
export function manifestProblems(manifest) {
  if (type(manifest) !== 'object') return ['manifest is not an object'];
  const problems = [];
  if (manifest.format !== FORMAT) problems.push(`format must be ${FORMAT}`);
  if (!SITES.includes(manifest.site)) problems.push(`site must be one of ${SITES.join(', ')}`);
  if (typeof manifest.origin !== 'string' || !/^https?:\/\/[^/]+$/.test(manifest.origin)) problems.push('origin must be a scheme and host, with no path');
  if (manifest.shards !== undefined) {
    if (!Array.isArray(manifest.shards) || manifest.shards.some(shard => typeof shard !== 'string' || !/^\/docs\/manifest-[a-z0-9-]+\.json$/.test(shard))) problems.push('shards must be a list of /docs/manifest-<name>.json paths');
    if (manifest.entries !== undefined) problems.push('a sharded manifest lists shards, not entries');
    return problems;
  }
  if (!Array.isArray(manifest.entries)) return [...problems, 'entries must be a list'];
  const seen = new Set();
  for (const entry of manifest.entries) {
    problems.push(...entryProblems(entry, manifest.site));
    if (entry && seen.has(entry.id)) problems.push(`${entry.id}: duplicate id`);
    if (entry) seen.add(entry.id);
  }
  return problems;
}

/**
 * Add generated `used_by` reverse links: for every entry A that `uses` or `explains` B, B lists A.
 * Mutates and returns the entries; IDs that are not among them (other sites) are skipped.
 * @param {object[]} entries
 * @returns {object[]}
 */
export function addReverseLinks(entries) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  for (const entry of entries) if (entry.links) delete entry.links.used_by;
  for (const entry of entries) {
    for (const name of ['uses', 'explains']) for (const target of entry.links?.[name] || []) {
      const other = byId.get(target);
      if (!other) continue;
      other.links ||= {};
      const list = (other.links.used_by ||= []);
      if (!list.includes(entry.id)) list.push(entry.id);
    }
  }
  for (const entry of entries) if (entry.links?.used_by) entry.links.used_by.sort();
  return entries;
}

/**
 * Resolve IDs across several manifests.
 * @param {object[]} manifests whole (unsharded) manifests, one per site
 * @returns {{ get: (id: string) => object | undefined, url: (id: string) => string | null, has: (id: string) => boolean, entries: () => object[] }}
 */
export function createResolver(manifests) {
  const map = new Map();
  for (const manifest of manifests) for (const entry of manifest.entries || []) map.set(entry.id, { ...entry, origin: manifest.origin });
  return {
    get: id => map.get(id),
    has: id => map.has(id),
    entries: () => [...map.values()],
    url(id, fromOrigin) {
      const entry = map.get(id);
      if (!entry) return null;
      if (/^https:/.test(entry.url)) return entry.url;
      return entry.origin === fromOrigin ? entry.url : entry.origin + entry.url;
    }
  };
}
