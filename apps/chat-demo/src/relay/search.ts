// Search in the demo: the SDK reads the query; this looks through the messages in memory. Search by
// meaning is a word list here, where a real relay compares meanings with a model.
import { parseSearchQuery, permalink, searchIsEmpty, searchPlacesIn, type ChatMessage, type ChatSearchPage, type ChatSearchQuery, type ChatSearchResult, type SearchHas, type SearchTerm } from "@subetha/sdk/chat";
import { bareName, isChannel, memberOf, RELAY, RelayError, type DemoRoom, type DemoState, type DemoWorkspace } from "./state.ts";

/** Words that mean about the same, in the sample conversations. */
const ALIKE = [
  ["outage", "incident", "down", "broken", "failing", "errors", "alert", "502", "timeout", "crash"],
  ["release", "ship", "deploy", "rollout", "launch", "publish", "canary"],
  ["money", "refund", "charge", "charged", "billing", "invoice", "price", "pricing", "cost", "paid", "payment"],
  ["customer", "marina", "harbor", "skipper", "support", "ticket", "complaint"],
  ["tide", "tides", "water", "depth", "sea", "level", "keel"],
  ["slow", "latency", "performance", "speed", "p95"],
  ["undo", "rollback", "revert", "rolled"],
  ["new", "onboarding", "welcome", "start", "started", "joined"],
  ["rule", "rules", "policy", "allowed", "guidelines", "convention"],
  ["bug", "defect", "wrong", "fix", "fixed", "flaky", "regression"],
];
const IGNORED = new Set(["the", "and", "for", "was", "were", "did", "does", "how", "what", "when", "why", "who", "with", "that", "this", "our", "are", "you", "get", "got", "has", "have", "about", "where", "from"]);

const wordsOf = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** [start, end) of every match of a term in a text. */
function findTerm(text: string, t: SearchTerm): [number, number][] {
  const body = wordsOf(t.text).join("[^\\p{L}\\p{N}]+");
  if (!body) return [];
  return [...text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${body}${t.prefix ? "[\\p{L}\\p{N}]*" : ""}(?![\\p{L}\\p{N}])`, "giu"))].map((m) => [m.index, m.index + m[0].length]);
}

const typesOf = (m: ChatMessage) => ((m.attachments ?? []) as { type?: string }[]).map((a) => a.type ?? "");
const HAS: Record<SearchHas, (m: ChatMessage) => boolean> = {
  link: (m) => /https?:\/\//.test(m.message ?? ""),
  file: (m) => !!m.attachments?.length,
  image: (m) => typesOf(m).some((t) => t.startsWith("image/")),
  video: (m) => typesOf(m).some((t) => t.startsWith("video/")),
  audio: (m) => typesOf(m).some((t) => t.startsWith("audio/")),
  pdf: (m) => typesOf(m).includes("application/pdf"),
};

function matchesFilters(ws: DemoWorkspace, room: DemoRoom, m: ChatMessage, q: ChatSearchQuery, me: string): boolean {
  const you = memberOf(ws, me)!.handle, real = (h: string) => (h === "me" ? you : h);
  if (q.from.length && !q.from.some((h) => real(h) === m.from?.handle)) return false;
  if (q.with.length && (isChannel(room) || !q.with.every((h) => ws.members.some((x) => x.handle === real(h) && x.account in room.members)))) return false;
  if (q.mentions.length && !q.mentions.some((h) => m.mentions?.includes(real(h)))) return false;
  if (q.toMe && !m.mentions?.some((h) => [you, "here", "channel", "everyone"].includes(h))) return false;
  if (q.since !== undefined && m.time < q.since) return false;
  if (q.until !== undefined && m.time >= q.until) return false;
  if (!q.has.every((h) => HAS[h](m))) return false;
  if (q.is.includes("system") && m.kind !== "system") return false;
  const either = (a: "thread" | "dm", b: "root" | "channel", isA: boolean) => (q.is.includes(a) || q.is.includes(b) ? (isA ? q.is.includes(a) : q.is.includes(b)) : true);
  return either("thread", "root", !!m.thread) && either("dm", "channel", !isChannel(room));
}

/** The part of a message around its first match, and where the matches are in it. */
function snippetOf(text: string, marks: [number, number][]): { snippet: string; marks: [number, number][] } {
  const first = marks[0]?.[0] ?? 0;
  const start = first > 60 ? text.lastIndexOf(" ", first - 40) + 1 : 0;
  const end = Math.min(text.length, start + 200);
  const lead = start ? "…" : "";
  return {
    snippet: `${lead}${text.slice(start, end)}${end < text.length ? "…" : ""}`,
    marks: marks.filter(([a, b]) => a >= start && b <= end).sort((a, b) => a[0] - b[0]).filter(([a], i, all) => !i || a >= all[i - 1]![1]).map(([a, b]) => [a - start + lead.length, b - start + lead.length]),
  };
}

export type Sort = ChatSearchPage["sort"];
interface Hit { ws: DemoWorkspace; room: DemoRoom; m: ChatMessage; score: number; marks: [number, number][] }

function hitsIn(ws: DemoWorkspace, q: ChatSearchQuery, sort: Sort, me: string): Hit[] {
  const places = searchPlacesIn(q, ws.name);
  if (!places) return [];
  const terms = q.terms.filter((t) => !t.negate), not = q.terms.filter((t) => t.negate);
  const asked = terms.flatMap((t) => wordsOf(t.text)).filter((w) => w.length > 2 && !IGNORED.has(w));
  const alike = new Set(asked.flatMap((w) => [w, ...ALIKE.filter((g) => g.some((x) => x === w || x === w.replace(/s$/, ""))).flat()]));
  const out: Hit[] = [];
  for (const room of ws.rooms) {
    // The relay can't read encrypted rooms, so it can't search them.
    if (!(me in room.members) || room.encrypted || ("channels" in places && !(isChannel(room) && places.channels.includes(bareName(room.id))))) continue;
    for (const m of room.messages) {
      const text = m.message ?? "";
      if (m.deleted_at || m.enc !== undefined || !matchesFilters(ws, room, m, q, me) || not.some((t) => findTerm(text, t).length)) continue;
      if (sort === "semantic") {
        const close = [...new Set(wordsOf(text))].filter((w) => alike.has(w));
        if (close.length || !asked.length) out.push({ ws, room, m, score: close.length + close.filter((w) => asked.includes(w)).length, marks: close.flatMap((w) => findTerm(text, { text: w })) });
        continue;
      }
      const found = terms.map((t) => findTerm(text, t));
      if (found.every((f) => f.length)) out.push({ ws, room, m, score: found.flat().length / Math.sqrt(text.length + 1), marks: found.flat() });
    }
  }
  return out;
}

const resultOf = ({ ws, room, m, marks }: Hit, all: boolean): ChatSearchResult => ({
  ...(all ? { workspace: ws.name } : {}), id: m.id, ...(isChannel(room) ? { channel: bareName(room.id) } : { dm: bareName(room.id) }), ...(m.thread ? { thread: m.thread } : {}),
  kind: m.kind, time: m.time, from: { account: m.from?.account ?? null, ...(m.from?.handle ? { handle: m.from.handle } : {}) },
  ...snippetOf(m.message ?? "", marks),
  permalink: isChannel(room)
    ? permalink(RELAY, { workspace: ws.name, channel: bareName(room.id), ...(m.thread ? { id: m.thread, reply: m.id } : { id: m.id }) })
    : `${RELAY}/chat/@${ws.name}/~${bareName(room.id)}/${m.thread ? `${m.thread}?reply=${m.id}` : m.id}`,
});

/** A page of results in the given workspaces. */
export function search(state: DemoState, workspaces: DemoWorkspace[], text: string, o: { sort: Sort; limit: number; cursor: number; all: boolean }): ChatSearchPage {
  const q = parseSearchQuery(text);
  if (q.errors.length) throw new RelayError("bad_request", q.errors.join("; "));
  if (searchIsEmpty(q)) throw new RelayError("bad_request", "type something to search for");
  const hits = workspaces.flatMap((w) => hitsIn(w, q, o.sort, state.me.id));
  hits.sort((a, b) => (o.sort === "recent" ? 0 : b.score - a.score) || (a.m.id < b.m.id ? 1 : -1));
  const end = o.cursor + o.limit;
  return { results: hits.slice(o.cursor, end).map((h) => resultOf(h, o.all)), has_more: hits.length > end, ...(hits.length > end ? { cursor: String(end) } : {}), sort: o.sort, query: text };
}
