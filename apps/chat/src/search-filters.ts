// The search panel's filter chips (CHAT_SEARCH_PLAN.md §6): each qualifier in the query text
// (in:, from:, with:, mentions:, to:, has:, is:, dates) shows as a chip, and chips add or remove qualifiers by
// editing the text. The text stays the one source of truth: removing a chip takes out only its own
// words, so everything else, mistakes included, stays as typed.
import { formatSearchQuery, parseSearchQuery, type ChatSearchQuery } from "@subetha/sdk/chat";

export interface SearchChip {
  /** What the chip stands for: one qualifier, or `date` for all the date words together. */
  key: string;
  label: string;
}

const EMPTY: ChatSearchQuery = { terms: [], in: [], workspaces: [], places: [], from: [], with: [], mentions: [], has: [], is: [], errors: [] };

/** Splits like the SDK's parser: on spaces, keeping "quoted phrases" (and key:"values") together. */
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

/** The chip one word of the query makes, if it's a qualifier that reads. */
function chipOf(word: string): SearchChip | null {
  const q = parseSearchQuery(word);
  if (q.errors.length || q.terms.length) return null;
  if (q.since !== undefined || q.until !== undefined) return { key: "date", label: "date" };
  const label = formatSearchQuery(q);
  return label ? { key: label, label } : null;
}

/** The chips for a query's text, in the order they're written; dates make one chip. */
export function searchChips(text: string, now = Date.now()): SearchChip[] {
  const out: SearchChip[] = [];
  for (const word of tokens(text)) {
    const c = chipOf(word);
    if (c && !out.some((o) => o.key === c.key)) out.push(c);
  }
  const date = out.find((c) => c.key === "date");
  if (date) {
    const q = parseSearchQuery(text, now);
    date.label = formatSearchQuery({ ...EMPTY, ...(q.since !== undefined ? { since: q.since } : {}), ...(q.until !== undefined ? { until: q.until } : {}) }) || "date";
  }
  return out;
}

/** The text without a chip's words. */
export function removeChip(text: string, key: string): string {
  return tokens(text).filter((w) => chipOf(w)?.key !== key).join(" ");
}

/** The text with a filter added: a new date replaces the old one, and a filter already there isn't repeated. */
export function addFilter(text: string, filter: string): string {
  const c = chipOf(filter);
  if (!c) return text;
  const words = tokens(c.key === "date" ? removeChip(text, "date") : text);
  if (c.key !== "date" && words.some((w) => chipOf(w)?.key === c.key)) return words.join(" ");
  return [...words, filter].join(" ");
}

export interface FilterOption { label: string; filter: string }
export interface FilterGroup { label: string; options: FilterOption[] }

/**
 * The filters the panel offers, from what the app knows: the member's workspaces (across
 * workspaces), and the open workspace's channels and members.
 */
export function filterGroups(o: { all: boolean; workspaces: string[]; channels: string[]; members: string[]; self?: string; now?: number }): FilterGroup[] {
  const now = new Date(o.now ?? Date.now());
  const month = now.toISOString().slice(0, 7), year = now.toISOString().slice(0, 4);
  const others = o.members.filter((h) => h !== o.self);
  const groups: FilterGroup[] = [];
  if (o.all && o.workspaces.length) groups.push({ label: "Workspace", options: o.workspaces.map((w) => ({ label: `@${w}`, filter: `in:@${w}` })) });
  if (o.channels.length) groups.push({ label: "In channel", options: o.channels.map((c) => ({ label: `#${c}`, filter: `in:#${c}` })) });
  groups.push({ label: "From", options: [{ label: "Me", filter: "from:me" }, ...others.map((h) => ({ label: `@${h}`, filter: `from:@${h}` }))] });
  if (others.length) groups.push({ label: "DMs with", options: others.map((h) => ({ label: `@${h}`, filter: `with:@${h}` })) });
  groups.push({ label: "Mentions", options: [
    { label: "Me, by name", filter: "mentions:me" }, { label: "Me, or @here/@channel", filter: "to:me" },
    ...others.map((h) => ({ label: `@${h}`, filter: `mentions:@${h}` })),
  ] });
  groups.push({ label: "Has", options: [
    { label: "A link", filter: "has:link" }, { label: "A file", filter: "has:file" }, { label: "An image", filter: "has:image" },
    { label: "A video", filter: "has:video" }, { label: "Audio", filter: "has:audio" }, { label: "A PDF", filter: "has:pdf" },
  ] });
  groups.push({ label: "Kind", options: [
    { label: "In DMs", filter: "is:dm" }, { label: "In channels", filter: "is:channel" },
    { label: "Replies", filter: "is:thread" }, { label: "Not replies", filter: "is:root" }, { label: "System messages", filter: "is:system" },
  ] });
  groups.push({ label: "Date", options: [
    { label: "Today", filter: "on:today" }, { label: "Yesterday", filter: "on:yesterday" },
    { label: "This month", filter: `during:${month}` }, { label: "This year", filter: `during:${year}` },
  ] });
  return groups;
}
