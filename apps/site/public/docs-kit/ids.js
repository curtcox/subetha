/**
 * Entry IDs of the dba-docs/1 manifest (spec/docs-manifest.md §2). Pure: runs in browsers and Node.
 */

/** Sites that publish a manifest, plus `x` (interop and vendor recipes, published by dba). */
export const SITES = Object.freeze(['dba', 'hashbin', 'cronly', 'subetha']);
/** Entry kinds and the path segment each uses in an ID. */
export const KINDS = Object.freeze({ concept: 'concept', operation: 'op', error: 'error', price: 'price', tool: 'tool', cli: 'cli', guide: 'guide', example: 'example', vendor: null });
/** Typed link names an entry may carry. */
export const LINK_TYPES = Object.freeze(['uses', 'explains', 'see_also', 'requires']);
/** Entry statuses. */
export const STATUSES = Object.freeze(['stable', 'beta', 'not_live']);

const SEGMENT_KIND = Object.fromEntries(Object.entries(KINDS).filter(([, segment]) => segment).map(([kind, segment]) => [segment, kind]));
const ID = /^(dba|hashbin|cronly|subetha|x):(concept|op|error|price|tool|cli|guide|example)\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;
const VENDOR = /^vendor:([a-z0-9][a-z0-9-]{0,63})$/;

/**
 * Parse an entry ID.
 * @param {string} id
 * @returns {{ site: string, kind: string, slug: string } | null} null when the ID is malformed
 */
export function parseId(id) {
  if (typeof id !== 'string') return null;
  const vendor = VENDOR.exec(id);
  if (vendor) return { site: 'vendor', kind: 'vendor', slug: vendor[1] };
  const match = ID.exec(id);
  if (!match) return null;
  const kind = SEGMENT_KIND[match[2]];
  // Only examples (interop and vendor recipes) live under `x:`.
  if (match[1] === 'x' && kind !== 'example') return null;
  return { site: match[1], kind, slug: match[3] };
}

/**
 * Build an entry ID.
 * @param {string} site
 * @param {string} kind one of KINDS
 * @param {string} slug
 * @returns {string}
 */
export function makeId(site, kind, slug) {
  if (kind === 'vendor') return `vendor:${slug}`;
  const id = `${site}:${KINDS[kind]}/${slug}`;
  if (!parseId(id)) throw new Error(`invalid docs id ${id}`);
  return id;
}

/** True for a well-formed entry ID. */
export const isId = id => parseId(id) !== null;

/**
 * Which site's manifest holds an entry: its own site, with `x:` and `vendor:` entries on dba.
 * @param {string} id
 * @returns {string | null}
 */
export function publisherOf(id) {
  const parsed = parseId(id);
  if (!parsed) return null;
  return parsed.site === 'x' || parsed.site === 'vendor' ? 'dba' : parsed.site;
}

/**
 * A URL-fragment-safe slug for a heading or name ("Low-balance alerts" → "low-balance-alerts").
 * @param {string} text
 * @returns {string}
 */
export function slugify(text) {
  return String(text).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'section';
}

/** The slug part of an ID ("dba:op/get_x" → "get_x", "vendor:github" → "github"). */
export const slugOf = id => parseId(id)?.slug ?? String(id);
