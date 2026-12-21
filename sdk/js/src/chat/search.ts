// Workspace search queries (spec/chat.md §10.2): words, "phrases", -exclusions and prefix* terms,
// with Slack-style modifiers — in:#channel, in:@workspace, in:@workspace/#channel, from:@member,
// with:@member, mentions:@member, to:me, before:/after:/on:/during: dates, has:link, has:file,
// has:image, has:video, has:audio, has:pdf, and is:thread, is:root, is:system, is:dm, is:channel. Dates are UTC days. The relay turns the terms into an SQLite FTS5
// expression with searchMatch(); formatSearchQuery() writes a query back as text.

import { WORKSPACE_RE } from "./names.ts";

export interface SearchTerm {
  text: string;
  /** A quoted phrase (its words in order). */
  phrase?: boolean;
  /** `word*`: words starting with this. */
  prefix?: boolean;
  /** `-word`: messages without it. */
  negate?: boolean;
}

export type SearchHas = "link" | "file" | "image" | "video" | "audio" | "pdf";
/**
 * `thread` (replies) and `root` (not replies) are one group, `dm` and `channel` another: values in
 * a group OR together (both is everything). `system` (system messages) narrows on its own.
 */
export type SearchIs = "thread" | "root" | "system" | "dm" | "channel";

/** A channel in a named workspace, from in:@workspace/#channel. */
export interface SearchPlace {
  workspace: string;
  channel: string;
}

export interface ChatSearchQuery {
  terms: SearchTerm[];
  /** Channel names from in:#name (without `#`), in whichever workspace is searched. */
  in: string[];
  /** Workspace handles from in:@workspace (without `@`). */
  workspaces: string[];
  /** Channels in a named workspace, from in:@workspace/#channel. */
  places: SearchPlace[];
  /** Member handles from from:@handle (without `@`); `me` stays `me`. */
  from: string[];
  /** Member handles from with:@handle: DMs that include every one of them; `me` stays `me`. */
  with: string[];
  /**
   * Handles from mentions:@handle: messages that mention any of them. `me` stays `me`; `here`,
   * `channel` and `everyone` are the keywords.
   */
  mentions: string[];
  /** to:me: messages that mention me, or @here/@channel/@everyone in rooms I'm in. */
  toMe?: true;
  /** Unix seconds: messages at or after. */
  since?: number;
  /** Unix seconds: messages before. */
  until?: number;
  has: SearchHas[];
  is: SearchIs[];
  /** What couldn't be read (the relay answers 400 with these). */
  errors: string[];
}

const MODIFIERS = new Set(["in", "from", "with", "mentions", "to", "before", "after", "on", "during", "has", "is"]);
const HAS: readonly SearchHas[] = ["link", "file", "image", "video", "audio", "pdf"];
const IS: readonly SearchIs[] = ["thread", "root", "system", "dm", "channel"];
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
const HANDLE_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const DAY = 86400;

/** Splits on spaces, keeping "quoted phrases" (and key:"quoted values") together. */
export function tokenizeSearchQuery(q: string): string[] {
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
  const out: ChatSearchQuery = { terms: [], in: [], workspaces: [], places: [], from: [], with: [], mentions: [], has: [], is: [], errors: [] };
  const narrow = (since: number | undefined, until: number | undefined) => {
    if (since !== undefined) out.since = Math.max(out.since ?? since, since);
    if (until !== undefined) out.until = Math.min(out.until ?? until, until);
  };
  for (const raw of tokenizeSearchQuery(q)) {
    const colon = raw.indexOf(":");
    const key = colon > 0 ? raw.slice(0, colon).toLowerCase() : "";
    if (MODIFIERS.has(key) && colon < raw.length - 1) {
      const value = unquote(raw.slice(colon + 1)).trim();
      switch (key) {
        case "in": {
          const v = value.toLowerCase();
          if (v.startsWith("@")) {
            // in:@workspace or in:@workspace/#channel
            const slash = v.indexOf("/");
            const ws = v.slice(1, slash < 0 ? undefined : slash);
            const ch = slash < 0 ? null : v.slice(slash + 1).replace(/^#/, "");
            if (!WORKSPACE_RE.test(ws)) out.errors.push(`in:${value} isn't a workspace`);
            else if (ch === null) out.workspaces.push(ws);
            else if (CHANNEL_RE.test(ch)) out.places.push({ workspace: ws, channel: ch });
            else out.errors.push(`in:${value} isn't a channel in a workspace (in:@workspace/#channel)`);
            break;
          }
          const name = v.replace(/^#/, "");
          if (CHANNEL_RE.test(name)) out.in.push(name); else out.errors.push(`in:${value} isn't a channel name`);
          break;
        }
        case "from":
        case "with":
        case "mentions": {
          const h = value.replace(/^@/, "").toLowerCase();
          if (HANDLE_RE.test(h)) out[key].push(h); else out.errors.push(`${key}:${value} isn't a member handle`);
          break;
        }
        case "to":
          if (value.toLowerCase() === "me") out.toMe = true; else out.errors.push(`to:${value} (use to:me)`);
          break;
        case "has":
          if ((HAS as readonly string[]).includes(value.toLowerCase())) out.has.push(value.toLowerCase() as SearchHas);
          else out.errors.push(`has:${value} (use has:link, has:file, has:image, has:video, has:audio or has:pdf)`);
          break;
        case "is":
          if ((IS as readonly string[]).includes(value.toLowerCase())) out.is.push(value.toLowerCase() as SearchIs);
          else out.errors.push(`is:${value} (use is:thread, is:root, is:system, is:dm or is:channel)`);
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
  out.workspaces = [...new Set(out.workspaces)];
  out.places = out.places.filter((p, i) => out.places.findIndex((o) => o.workspace === p.workspace && o.channel === p.channel) === i);
  out.from = [...new Set(out.from)];
  out.with = [...new Set(out.with)];
  out.mentions = [...new Set(out.mentions)];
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
  return !q.terms.some((t) => !t.negate) && !q.in.length && !q.workspaces.length && !q.places.length && !q.from.length && !q.with.length
    && !q.mentions.length && !q.toMe && q.since === undefined && q.until === undefined && !q.has.length && !q.is.length;
}

/**
 * Where a query looks in one workspace. The in: qualifiers OR together: `everywhere` when none is
 * given or in:@workspace names this one; otherwise the channels named for it (in:#name, and
 * in:@workspace/#name for this workspace); null when they name nothing here.
 */
export function searchPlacesIn(q: ChatSearchQuery, workspace: string): { everywhere: true } | { channels: string[] } | null {
  if (!q.in.length && !q.workspaces.length && !q.places.length) return { everywhere: true };
  if (q.workspaces.includes(workspace)) return { everywhere: true };
  const channels = [...new Set([...q.in, ...q.places.filter((p) => p.workspace === workspace).map((p) => p.channel)])];
  return channels.length ? { channels } : null;
}

const ymd = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);

function formatTerm(t: SearchTerm): string {
  const body = t.phrase ? `"${t.text}"` : `${t.text}${t.prefix ? "*" : ""}`;
  return t.negate ? `-${body}` : body;
}

/**
 * A query as search-box text: what parseSearchQuery reads back as the same query. Terms first,
 * then qualifiers in a fixed order. Dates are whole UTC days (on: for one day, else after:/before:).
 */
export function formatSearchQuery(q: Omit<ChatSearchQuery, "errors"> & { errors?: string[] }): string {
  const parts = q.terms.map(formatTerm);
  parts.push(...q.workspaces.map((w) => `in:@${w}`));
  parts.push(...q.places.map((p) => `in:@${p.workspace}/#${p.channel}`));
  parts.push(...q.in.map((c) => `in:#${c}`));
  parts.push(...q.from.map((h) => (h === "me" ? "from:me" : `from:@${h}`)));
  parts.push(...q.with.map((h) => (h === "me" ? "with:me" : `with:@${h}`)));
  parts.push(...(q.mentions ?? []).map((h) => (h === "me" ? "mentions:me" : `mentions:@${h}`)));
  if (q.toMe) parts.push("to:me");
  const since = q.since === undefined ? undefined : Math.floor(q.since / DAY) * DAY;
  const until = q.until === undefined ? undefined : Math.ceil(q.until / DAY) * DAY;
  if (since !== undefined && until !== undefined && until - since === DAY) parts.push(`on:${ymd(since)}`);
  else {
    if (since !== undefined) parts.push(`after:${ymd(since - DAY)}`);
    if (until !== undefined) parts.push(`before:${ymd(until)}`);
  }
  parts.push(...q.has.map((h) => `has:${h}`));
  parts.push(...q.is.map((i) => `is:${i}`));
  return parts.join(" ");
}
