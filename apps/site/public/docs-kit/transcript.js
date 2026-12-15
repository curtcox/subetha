/**
 * Example transcripts (todo/interactive_docs.md §4.1, §5.6): what CI saw on a clean run, with ids
 * and secrets replaced by stable placeholders, and a fetch that answers from it (Preview). Pure.
 */
import { RunStopped } from './runner-core.js';

export const TRANSCRIPT_FORMAT = 'dba-docs-transcript/1';
/** A timestamp in a transcript: every NumericDate becomes this, so transcripts do not drift. */
export const FIXED_TIME = 1800000000;
const FIXED_DATE = new Date(FIXED_TIME * 1000).toISOString().slice(0, 10);
const FIXED_ISO = new Date(FIXED_TIME * 1000).toISOString();
// Server ids are a prefix and upper-case letters and digits (crd_K3J8P1W6ZQ); lower-case words
// such as error codes and claim names (gate_webhook, sub_github) never match.
const ID_PREFIXES = ['crd', 'dev', 'acct', 'enr', 'tok', 'lnk', 'dbak', 'dbae', 'dbag', 'gate', 'sup', 'rcv', 'wtp', 'gte', 'grq', 'key', 'user', 'job', 'top', 'app', 'idn', 'dpn', 'evt'];
const ID = new RegExp(`\\b(${ID_PREFIXES.join('|')})_[0-9A-Z]{8,}\\b`, 'g');
// Lookarounds, not \b: base64url values may start or end with '-', where \b finds no boundary
// beside a quote and the match would shrink past the value's edge (about 3% of random keys).
const B64U_EDGE_BEFORE = '(?<![A-Za-z0-9_-])'; const B64U_EDGE_AFTER = '(?![A-Za-z0-9_-])';
const JWS = new RegExp(`${B64U_EDGE_BEFORE}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}${B64U_EDGE_AFTER}`, 'g');
const LONG_SECRET = new RegExp(`${B64U_EDGE_BEFORE}[A-Za-z0-9_-]{43,}${B64U_EDGE_AFTER}`, 'g');
// Any key ending in _at is a time (created_at, last_issued_at), as are these.
const TIME_KEYS = /^(iat|nbf|exp|t|at|time|created|not_before|not_after|last_used|ts)$|_at$/;
// Random UUIDs (a deposit's ledger id) become numbered all-zero ones, still UUID-shaped.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

/**
 * A redactor with stable, numbered placeholders: the same real value always maps to the same
 * placeholder within one transcript, so later steps that reuse an id still line up.
 * @param {Record<string, string>} origins real origin → placeholder (e.g. "http://localhost:8788" → "https://devicebasedauth.org")
 * @param {Record<string, string>} [literals] other exact strings to replace (a local account name)
 */
export function createRedactor(origins = {}, literals = {}) {
  const map = new Map(); const counts = {};
  const placeholder = (value, prefix) => {
    if (!map.has(value)) { counts[prefix] = (counts[prefix] || 0) + 1; map.set(value, `${prefix}_EXAMPLE${String(counts[prefix]).padStart(4, '0')}`); }
    return map.get(value);
  };
  const uuids = new Map();
  const uuid = value => {
    if (/^0{8}-0{4}-0{4}-0{4}-\d{12}$/.test(value)) return value;
    if (!uuids.has(value)) uuids.set(value, `00000000-0000-0000-0000-${String(uuids.size + 1).padStart(12, '0')}`);
    return uuids.get(value);
  };
  const text = value => {
    let out = String(value);
    for (const [real, shown] of Object.entries({ ...origins, ...literals })) out = out.split(real).join(shown);
    return out
      .replace(/\/status\/v1\/lists\/\d+/g, '/status/v1/lists/0')
      .replace(JWS, '<signed-jwt>')
      .replace(ID, (whole, prefix) => placeholder(whole, prefix))
      .replace(UUID, whole => uuid(whole))
      .replace(LONG_SECRET, whole => (/EXAMPLE\d{4}$/.test(whole) ? whole : '<secret>'));
  };
  const walk = (value, key) => {
    if (Array.isArray(value)) return value.map(item => walk(item));
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, inner]) => [text(name), walk(inner, name)]));
    // A credential's status-list position depends on what else the server issued.
    if (typeof value === 'number' && (key === 'idx' || key === 'shard')) return 0;
    if (typeof value === 'number' && key && TIME_KEYS.test(key) && value > 1e9 && value < 1e11) return FIXED_TIME;
    if (typeof value === 'number' && key && TIME_KEYS.test(key) && value > 1e12 && value < 1e14) return FIXED_TIME * 1000;
    // Calendar periods (a month "2026-12", a day "2026-12-04") change with the day CI runs.
    if (typeof value === 'string' && /^\d{4}-\d{2}(-\d{2})?$/.test(value)) return FIXED_DATE.slice(0, value.length);
    // ISO date-times (as_of, checked_at): the same fixed moment, keeping the value's precision.
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return FIXED_ISO.slice(0, value.length - 1) + 'Z';
    // JSON inside a string (an MCP tool result's text) is redacted as JSON, so its times are fixed too.
    if (typeof value === 'string' && /^\s*[{[]/.test(value)) {
      let inner; try { inner = JSON.parse(value); } catch { inner = undefined; }
      if (inner !== undefined && typeof inner === 'object' && inner !== null) return JSON.stringify(walk(inner));
    }
    if (typeof value === 'string') return text(value);
    return value;
  };
  return { text, value: walk };
}

/**
 * True when text still holds something shaped like a key, token or secret (a test fails on it).
 * @param {string} text
 * @returns {string | null} the first match, or null
 */
export function secretShaped(text) {
  const patterns = [JWS, /\b(dbak|dbae|dbag|sk|pk|rk|whsec)_(?!EXAMPLE)[A-Za-z0-9]{12,}/, /"d"\s*:\s*"[A-Za-z0-9_-]{40,}"/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\bLocalDev\b/];
  for (const pattern of patterns) {
    const match = new RegExp(pattern.source).exec(text);
    if (match) return match[0];
  }
  const ids = text.match(ID) || [];
  const real = ids.find(id => !/_EXAMPLE\d{4}/.test(id));
  return real || null;
}

/**
 * A fetch that answers from a transcript, in order (Preview). The first request that does not
 * match the recording stops the run.
 * @param {object} transcript
 * @returns {(input: string, init?: object) => Promise<Response>}
 */
export function transcriptFetch(transcript) {
  const calls = transcript?.calls || [];
  let index = 0;
  return async (input, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const call = calls[index];
    const url = String(input);
    if (!call || call.method !== method || call.url !== url) {
      throw new RunStopped(`This needs a live run: the recording ${call ? `has ${call.method} ${call.url} next` : 'has no more requests'}, not ${method} ${url}`, 'needs_live_run');
    }
    index += 1;
    const body = typeof call.response.body === 'string' ? call.response.body : JSON.stringify(call.response.body);
    return new Response(body, { status: call.response.status, headers: { 'Content-Type': 'application/json', ...(call.charged ? { 'X-DBA-Cost-Microdollars': String(call.charged) } : {}) } });
  };
}
