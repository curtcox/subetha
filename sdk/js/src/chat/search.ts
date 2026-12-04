// Workspace search queries (spec/chat.md §10.2): words, "phrases", -exclusions and prefix* terms,
// with Slack-style modifiers — in:#channel, from:@member, before:/after:/on:/during: dates,
// has:link, has:file, is:thread. Dates are UTC days. The relay turns the terms into an SQLite FTS5
// expression with searchMatch().

export interface SearchTerm {
  text: string;
  /** A quoted phrase (its words in order). */
  phrase?: boolean;
  /** `word*`: words starting with this. */
  prefix?: boolean;
  /** `-word`: messages without it. */
  negate?: boolean;
}

export type SearchHas = "link" | "file";
export type SearchIs = "thread";

export interface ChatSearchQuery {
  terms: SearchTerm[];
  /** Channel names from in:#name (without `#`). */
  in: string[];
  /** Member handles from from:@handle (without `@`); `me` stays `me`. */
  from: string[];
  /** Unix seconds: messages at or after. */
  since?: number;
  /** Unix seconds: messages before. */
  until?: number;
  has: SearchHas[];
  is: SearchIs[];
  /** What couldn't be read (the relay answers 400 with these). */
  errors: string[];
}

const MODIFIERS = new Set(["in", "from", "before", "after", "on", "during", "has", "is"]);
const HAS: readonly string[] = ["link", "file"];
const IS: readonly string[] = ["thread"];
const DAY = 86400;

/** Splits on spaces, keeping "quoted phrases" (and key:"quoted values") together. */
function tokens(q: string): string[] {
  const out: string[] = [];
  let cur = "", quoted = false;
  for (const ch of q) {
    if (ch === '"') { quoted = !quoted; cur += ch; continue; }
    if (!quoted && /\s/.test(ch)) { if (cur) out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const unquote = (s: string) => (s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s.replace(/^"|"$/g, ""));

/**
 * A UTC date range for a date value: YYYY-MM-DD, YYYY-MM, YYYY, `today` or `yesterday`.
 * Returns [start, end) in Unix seconds, or null.
 */
export function dateRange(v: string, now = Date.now()): [number, number] | null {
  const s = v.toLowerCase();
  if (s === "today" || s === "yesterday") {
    const d = new Date(now);
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000 - (s === "yesterday" ? DAY : 0);
    return [start, start + DAY];
  }
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (mo < 1 || mo > 12 || back.getUTCDate() !== d) return null;
    return [t / 1000, t / 1000 + DAY];
  }
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m) {
    const [y, mo] = [Number(m[1]), Number(m[2])];
    if (mo < 1 || mo > 12) return null;
    return [Date.UTC(y, mo - 1, 1) / 1000, Date.UTC(y, mo, 1) / 1000];
  }
  m = /^(\d{4})$/.exec(s);
  if (m) return [Date.UTC(Number(m[1]), 0, 1) / 1000, Date.UTC(Number(m[1]) + 1, 0, 1) / 1000];
  return null;
}

/** Reads a search box's text. Unknown `key:value` words (URLs, times) are searched as text. */
export function parseSearchQuery(q: string, now = Date.now()): ChatSearchQuery {
  const out: ChatSearchQuery = { terms: [], in: [], from: [], has: [], is: [], errors: [] };
  const narrow = (since: number | undefined, until: number | undefined) => {
    if (since !== undefined) out.since = Math.max(out.since ?? since, since);
    if (until !== undefined) out.until = Math.min(out.until ?? until, until);
  };
  for (const raw of tokens(q)) {
    const colon = raw.indexOf(":");
    const key = colon > 0 ? raw.slice(0, colon).toLowerCase() : "";
    if (MODIFIERS.has(key) && colon < raw.length - 1) {
      const value = unquote(raw.slice(colon + 1)).trim();
      switch (key) {
        case "in": {
          const name = value.replace(/^#/, "").toLowerCase();
          if (/^[a-z0-9][a-z0-9_-]{0,79}$/.test(name)) out.in.push(name); else out.errors.push(`in:${value} isn't a channel name`);
          break;
        }
        case "from": {
          const h = value.replace(/^@/, "").toLowerCase();
          if (/^[a-z0-9][a-z0-9_.-]{0,62}$/.test(h)) out.from.push(h); else out.errors.push(`from:${value} isn't a member handle`);
          break;
        }
        case "has":
          if (HAS.includes(value.toLowerCase())) out.has.push(value.toLowerCase() as SearchHas); else out.errors.push(`has:${value} (use has:link or has:file)`);
          break;
        case "is":
          if (IS.includes(value.toLowerCase())) out.is.push(value.toLowerCase() as SearchIs); else out.errors.push(`is:${value} (use is:thread)`);
          break;
        default: {
          const r = dateRange(value, now);
          if (!r) { out.errors.push(`${key}:${value} isn't a date (YYYY-MM-DD, YYYY-MM, YYYY, today or yesterday)`); break; }
          if (key === "before") narrow(undefined, r[0]);
          else if (key === "after") narrow(r[1], undefined);
          else narrow(r[0], r[1]); // on:, during:
        }
      }
      continue;
    }
    let t = raw;
    const negate = t.length > 1 && t.startsWith("-");
    if (negate) t = t.slice(1);
    const phrase = t.length >= 2 && t.startsWith('"') && t.endsWith('"');
    t = phrase ? t.slice(1, -1) : t.replace(/"/g, "");
    let prefix = false;
    if (!phrase && t.endsWith("*")) { t = t.replace(/\*+$/, ""); prefix = true; }
    t = t.trim();
    if (!t || !/[\p{L}\p{N}]/u.test(t)) continue;
    if (prefix && [...t].length < 2) prefix = false;
    out.terms.push({ text: t, ...(phrase ? { phrase: true } : {}), ...(prefix ? { prefix: true } : {}), ...(negate ? { negate: true } : {}) });
  }
  out.in = [...new Set(out.in)];
  out.from = [...new Set(out.from)];
  out.has = [...new Set(out.has)];
  out.is = [...new Set(out.is)];
  if (out.since !== undefined && out.until !== undefined && out.since >= out.until) out.errors.push("the dates leave no time to search");
  return out;
}

/** One term as an FTS5 string (quoted, so punctuation and keywords like OR are plain text). */
function ftsTerm(t: SearchTerm): string {
  const q = `"${t.text.replace(/"/g, '""')}"`;
  return t.prefix ? `${q}*` : q;
}

/**
 * The FTS5 MATCH expression for a query's terms: `match` for what messages must contain, and
 * `exclude` for what they mustn't (used on its own when there are only exclusions). Null when
 * there's nothing of that kind.
 */
export function searchMatch(terms: readonly SearchTerm[]): { match: string | null; exclude: string | null } {
  const pos = terms.filter((t) => !t.negate).map(ftsTerm);
  const neg = terms.filter((t) => t.negate).map(ftsTerm);
  const exclude = neg.length ? neg.join(" OR ") : null;
  if (!pos.length) return { match: null, exclude };
  const base = pos.join(" AND ");
  return { match: exclude ? `(${base}) NOT (${exclude})` : base, exclude };
}

/** Whether a query asks for anything (terms or filters); an empty box searches nothing. */
export function searchIsEmpty(q: ChatSearchQuery): boolean {
  return !q.terms.some((t) => !t.negate) && !q.in.length && !q.from.length && q.since === undefined && q.until === undefined && !q.has.length && !q.is.length;
}
