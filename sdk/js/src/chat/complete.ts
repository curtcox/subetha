// Where the mentions, channel references and emoji are in a draft, with offsets: the shared
// core of the relay's lookup API (`GET /v1/chat/{ws}/complete`), the language server and editors.
// It uses the reference parser's tokenizer, so it finds exactly what parse() finds.
import { inlineAtoms, type InlineAtom } from "./markdown.ts";
import { SYSTEM_COMMAND_NAMES, type CommandArgsSchema } from "./commands.ts";

export type ChatTokenKind = "mention" | "channel" | "message_ref" | "emoji";

export interface ChatToken {
  kind: ChatTokenKind;
  /** UTF-16 offsets of the token in the text, end exclusive. */
  start: number;
  end: number;
  /** The token as written (`@alice`, `#general`, `#@acme/ops/01J…`, `:tada:`). */
  text: string;
  handle?: string;
  workspace?: string;
  channel?: string;
  id?: string;
  emoji?: string;
}

const FENCE_OPEN = /^ {0,3}```[A-Za-z0-9_+.#-]{0,32}[ \t]*$/;
const FENCE_CLOSE = /^ {0,3}```[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const BULLET = /^ {0,3}[-*+][ \t]+(.*)$/;
const ORDERED = /^ {0,3}\d{1,9}[.)][ \t]+(.*)$/;
const isBlank = (l: string) => /^[ \t]*$/.test(l);

interface Line { text: string; at: number }

/** The inline content of each line and where it starts, following parse()'s block rules. */
function contentLines(lines: Line[], depth: number, out: { lines: Line[]; code: [number, number][] }): void {
  let i = 0;
  while (i < lines.length) {
    const l = lines[i]!;
    if (isBlank(l.text)) { i++; continue; }
    if (FENCE_OPEN.test(l.text)) {
      const from = l.at;
      i++;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i]!.text)) i++;
      const last = lines[Math.min(i, lines.length - 1)]!;
      out.code.push([from, last.at + last.text.length]);
      i++;
      continue;
    }
    if (depth < 4 && QUOTE.test(l.text)) {
      const inner: Line[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!.text)) {
        const q = QUOTE.exec(lines[i]!.text)![0].length;
        inner.push({ text: lines[i]!.text.slice(q), at: lines[i]!.at + q });
        i++;
      }
      contentLines(inner, depth + 1, out);
      continue;
    }
    const item = BULLET.exec(l.text) ?? ORDERED.exec(l.text);
    if (item) {
      out.lines.push({ text: item[1]!, at: l.at + l.text.length - item[1]!.length });
      i++;
      continue;
    }
    const lead = /^[ \t]*/.exec(l.text)![0].length;
    out.lines.push({ text: l.text.slice(lead).replace(/[ \t]+$/, ""), at: l.at + lead });
    i++;
  }
}

function scan(text: string): { atoms: InlineAtom[]; code: [number, number][] } {
  const lines: Line[] = [];
  let at = 0;
  for (const t of text.split("\n")) { lines.push({ text: t.replace(/\r$/, ""), at }); at += t.length + 1; }
  const out = { lines: [] as Line[], code: [] as [number, number][] };
  contentLines(lines, 0, out);
  const atoms: InlineAtom[] = [];
  for (const l of out.lines) for (const a of inlineAtoms(l.text)) atoms.push({ node: a.node, start: a.start + l.at, end: a.end + l.at });
  for (const a of atoms) if (a.node.type === "code") out.code.push([a.start, a.end]);
  return { atoms, code: out.code };
}

/** Every mention, channel reference and emoji shortcode in a draft, in order, as parse() sees them. */
export function chatTokens(text: string): ChatToken[] {
  const out: ChatToken[] = [];
  for (const { node: n, start, end } of scan(text).atoms) {
    const t = { start, end, text: text.slice(start, end) };
    if (n.type === "mention") out.push({ kind: "mention", ...t, handle: n.handle });
    else if (n.type === "channel") out.push({ kind: "channel", ...t, channel: n.name, ...(n.workspace ? { workspace: n.workspace } : {}) });
    else if (n.type === "message_ref") out.push({ kind: "message_ref", ...t, channel: n.channel, id: n.id, ...(n.workspace ? { workspace: n.workspace } : {}) });
    else if (n.type === "emoji") out.push({ kind: "emoji", ...t, emoji: n.name });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** True if `offset` is inside code (a fenced block or a code span). */
export function inCode(text: string, offset: number): boolean {
  return scan(text).code.some(([a, b]) => offset > a && offset < b);
}

export type CompletionKind = "mention" | "channel" | "emoji" | "command" | "command_arg";

export interface CommandArgWord {
  /** The word as parsed (unquoted if double-quoted). */
  text: string;
  /** UTF-16 offsets of the raw word in the text, end exclusive. */
  start: number;
  end: number;
  /** If `key=value`, the key before `=`. */
  key?: string;
  /** If `key=value`, the value after `=`. */
  value?: string;
}

export interface CompletionContext {
  kind: CompletionKind;
  /** What's typed after the sigil (`gen` for `#gen`; `@acme/` and `ops` are split for `#@acme/ops`). */
  query: string;
  /** For `#@ws/name`: the workspace. */
  workspace?: string;
  /** For `command_arg`: the command name (without `/`). */
  command?: string;
  /** For `command_arg` after `key=`: the argument name being filled. */
  arg?: string;
  /** For `command_arg`: 0-based index of the current argument word among words before the cursor. */
  argIndex?: number;
  /** For `command_arg`: the other argument words on the command line (excluding the word at the cursor). */
  args?: CommandArgWord[];
  /** Offsets of what a completion replaces (sigil included; for `key=val`, just `val`). */
  start: number;
  end: number;
}

interface ScannedWord extends CommandArgWord { raw: string; quoted: boolean }

function scanCommandWords(line: string, from: number): ScannedWord[] {
  const out: ScannedWord[] = [];
  let i = from;
  while (i < line.length) {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= line.length) break;
    const start = i;
    if (line[i] === '"') {
      i++;
      let val = "";
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) { val += line[i + 1]!; i += 2; }
        else { val += line[i]!; i++; }
      }
      if (i < line.length && line[i] === '"') i++;
      out.push({ raw: line.slice(start, i), text: val, start, end: i, quoted: true });
    } else {
      while (i < line.length && line[i] !== " " && line[i] !== "\t") i++;
      const raw = line.slice(start, i);
      const kv = /^([a-z][a-z0-9_]*)=([\s\S]*)$/.exec(raw);
      out.push({ raw, text: raw, start, end: i, quoted: false, ...(kv ? { key: kv[1]!, value: kv[2]! } : {}) });
    }
  }
  return out;
}

/** Command argument context at `offset` on line 0 of a `/command ...` draft, or null. */
export function commandArgAt(text: string, offset: number): CompletionContext | null {
  const before = text.slice(0, offset);
  const lineCmd = /^\/([a-z][a-z0-9_-]*)[ \t]+([^\r\n]*)$/.exec(before);
  if (!lineCmd) return null;
  const command = lineCmd[1]!;
  const nl = text.indexOf("\n");
  const rawEnd = nl < 0 ? text.length : nl;
  const lineEnd = rawEnd > 0 && text[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
  const line = text.slice(0, lineEnd);
  const scanned = scanCommandWords(line, 1 + command.length);
  const toWord = ({ text: w, start, end, key, value }: ScannedWord): CommandArgWord => ({ text: w, start, end, ...(key !== undefined ? { key, value } : {}) });
  const curIdx = scanned.findIndex((w) => offset >= w.start && offset <= w.end);
  if (curIdx >= 0) {
    const cur = scanned[curIdx]!;
    if (cur.quoted) return null;
    const args = scanned.filter((_, idx) => idx !== curIdx).map(toWord);
    const typed = line.slice(cur.start, offset);
    const kv = /^([a-z][a-z0-9_]*)=([\s\S]*)$/.exec(typed);
    if (kv) {
      const arg = kv[1]!;
      return { kind: "command_arg", command, arg, query: kv[2]!, argIndex: curIdx, args, start: cur.start + arg.length + 1, end: cur.end };
    }
    const eq = cur.raw.indexOf("=");
    return { kind: "command_arg", command, query: typed, argIndex: curIdx, args, start: cur.start, end: eq >= 0 ? cur.start + eq + 1 : cur.end };
  }
  const argIndex = scanned.filter((w) => w.end <= offset).length;
  return { kind: "command_arg", command, query: "", argIndex, args: scanned.map(toWord), start: offset, end: offset };
}

/** What's being typed at `offset`, if it can be completed. */
export function completionAt(text: string, offset: number): CompletionContext | null {
  const before = text.slice(0, offset);
  if (inCode(text, offset)) return null;
  // A command: `/name` at the very start of the message.
  const cmd = /^\/([a-z][a-z0-9_-]*)?$/.exec(before);
  if (cmd) return { kind: "command", query: cmd[1] ?? "", start: 0, end: offset + wordAfter(text, offset) };
  const m = /(^|[^\w@.#&/\\])(@[A-Za-z0-9-]*|#@([a-z0-9-]+)\/([A-Za-z0-9_-]*)|#@[a-z0-9-]*|#[A-Za-z][A-Za-z0-9_-]*|#|:[a-z0-9_+-]{1,64})$/.exec(before);
  if (m) {
    const start = offset - m[2]!.length;
    const end = offset + wordAfter(text, offset);
    const t = m[2]!;
    if (t[0] === "@") return { kind: "mention", query: t.slice(1).toLowerCase(), start, end };
    if (t[0] === ":") return { kind: "emoji", query: t.slice(1), start, end: text[end] === ":" ? end + 1 : end };
    if (m[3] !== undefined) return { kind: "channel", query: (m[4] ?? "").toLowerCase(), workspace: m[3], start, end };
    if (t.startsWith("#@")) return null; // still typing the workspace
    return { kind: "channel", query: t.slice(1).toLowerCase(), start, end };
  }
  return commandArgAt(text, offset);
}

const wordAfter = (text: string, offset: number) => /^[A-Za-z0-9_+-]*/.exec(text.slice(offset))![0].length;

export interface CommandCompletionItem {
  label: string;
  insert: string;
  itemKind?: "value" | "parameter" | "channel" | "member";
  detail?: string;
  description?: string;
  url?: string;
}

export interface CommandCompletionSource {
  /** Registered commands (with their `args` schemas). */
  commands?: readonly { name: string; usage?: string; description?: string; args?: CommandArgsSchema | null; channel?: string | null }[];
  /** Channels visible to the caller (for `/join`, `/leave`, `/search in:`). */
  channels?: readonly { name: string; private?: boolean; archived?: boolean; member_count?: number; description?: string; topic_line?: string }[];
  /** Workspace members (for `/invite`, `/kick`, `/dm`, `/search from:`). */
  members?: readonly { handle: string; name?: string | null; kind?: string; role?: string }[];
  /** Base URL for channel permalinks. */
  baseUrl?: string;
  /** Workspace handle for channel permalinks. */
  workspace?: string;
}

/** Which schema parameter is being filled at `at`, mirroring `parseCommandArgs()`. */
export function activeCommandArg(
  at: CompletionContext,
  schema: CommandArgsSchema | null | undefined,
): { active: string | null; named: Set<string>; open: string[]; unset: string[]; positionalBefore: number } {
  if (!schema) return { active: null, named: new Set(), open: [], unset: [], positionalBefore: 0 };
  const names = Object.keys(schema.properties);
  const named = new Set<string>();
  let positionalBefore = 0;
  for (const w of at.args ?? []) {
    if (w.key && names.includes(w.key)) named.add(w.key);
    else if (w.end <= at.start) positionalBefore++;
  }
  const open = names.filter((n) => !named.has(n));
  const unset = open.slice(positionalBefore);
  if (at.arg) return { active: names.includes(at.arg) ? at.arg : null, named, open, unset, positionalBefore };
  return { active: open[positionalBefore] ?? null, named, open, unset, positionalBefore };
}

const REMIND_PRESETS: readonly [string, string][] = [
  ["20m", "20 minutes"],
  ["1h", "1 hour"],
  ["2h", "2 hours"],
  ["1d", "1 day"],
  ["1w", "1 week"],
];
const SEARCH_HAS = ["link", "file", "image", "video", "audio", "pdf"] as const;
const SEARCH_IS = ["thread", "root", "system", "dm", "channel"] as const;

const quoteIfNeeded = (s: string) => (/\s/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s);

/** Argument completions for a `command_arg` context (built-in and schema-driven commands). */
export function completeCommandArgs(at: CompletionContext, source: CommandCompletionSource): CommandCompletionItem[] {
  if (at.kind !== "command_arg" || !at.command) return [];
  const q = at.query.toLowerCase();
  const cmd = at.command;

  const channelItems = (cq: string, prefix = "#"): CommandCompletionItem[] =>
    (source.channels ?? [])
      .filter((ch) => !ch.archived && ch.name.toLowerCase().includes(cq))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(cq)) - Number(!b.name.toLowerCase().startsWith(cq)) || a.name.localeCompare(b.name))
      .map((ch) => {
        const detail = ch.member_count !== undefined
          ? `${ch.private ? "private · " : ""}${ch.member_count} member${ch.member_count === 1 ? "" : "s"}`
          : (ch.private ? "private" : ch.topic_line || ch.description || undefined);
        const description = ch.description || ch.topic_line || undefined;
        return {
          label: `${prefix}${ch.name}`,
          insert: `${prefix}${ch.name}`,
          itemKind: "channel" as const,
          ...(detail ? { detail } : {}),
          ...(description ? { description } : {}),
          ...(source.baseUrl && source.workspace ? { url: `${source.baseUrl}/chat/@${source.workspace}/${ch.name}` } : {}),
        };
      });

  const memberItems = (mq: string, prefix = "@"): CommandCompletionItem[] =>
    (source.members ?? [])
      .filter((m) => m.handle.toLowerCase().startsWith(mq) || (m.name ?? "").toLowerCase().includes(mq))
      .map((m) => {
        const detail = [m.name, m.kind && m.kind !== "human" ? m.kind : null, m.role && m.role !== "member" ? m.role : null].filter(Boolean).join(" · ") || undefined;
        return { label: `${prefix}${m.handle}`, insert: `${prefix}${m.handle}`, itemKind: "member" as const, ...(detail ? { detail } : {}) };
      });

  if (SYSTEM_COMMAND_NAMES.has(cmd)) {
    if (at.arg) return [];
    const others = at.args ?? [];
    if (cmd === "join" || cmd === "leave") {
      if (others.length > 0) return [];
      return channelItems(q.replace(/^#/, ""));
    }
    if (cmd === "invite" || cmd === "kick") {
      if (others.length > 0) return [];
      return memberItems(q.replace(/^@/, ""));
    }
    if (cmd === "dm") {
      if ((at.argIndex ?? 0) > 0) return [];
      return memberItems(q.replace(/^@/, ""));
    }
    if (cmd === "remind") {
      const before = others.filter((w) => w.end <= at.start);
      if (before.length === 0) {
        if (/^\d/.test(q)) {
          return REMIND_PRESETS.filter(([d]) => d.startsWith(q))
            .map(([d, desc]) => ({ label: d, insert: `${d} `, itemKind: "value" as const, detail: `in ${desc}` }));
        }
        const all: CommandCompletionItem[] = [
          ...REMIND_PRESETS.map(([d, desc]) => ({ label: `in ${d}`, insert: `in ${d} `, itemKind: "value" as const, detail: `in ${desc}` })),
          { label: "at", insert: "at ", itemKind: "value" as const, detail: "at <YYYY-MM-DDTHH:MMZ>" },
        ];
        return all.filter((i) => i.label.startsWith(q));
      }
      if (before.length === 1 && before[0]!.text.toLowerCase() === "in") {
        return REMIND_PRESETS.filter(([d]) => d.startsWith(q))
          .map(([d, desc]) => ({ label: d, insert: `${d} `, itemKind: "value" as const, detail: desc }));
      }
      return [];
    }
    if (cmd === "search") {
      const mod = /^(in|from|with|mentions|to|has|is|on):([\s\S]*)$/i.exec(at.query);
      if (!mod) return [];
      const key = mod[1]!.toLowerCase(), val = mod[2]!.toLowerCase();
      if (key === "has") return SEARCH_HAS.filter((v) => v.startsWith(val)).map((v) => ({ label: `has:${v}`, insert: `has:${v}`, itemKind: "value", detail: `messages with ${v}` }));
      if (key === "is") return SEARCH_IS.filter((v) => v.startsWith(val)).map((v) => ({ label: `is:${v}`, insert: `is:${v}`, itemKind: "value", detail: `only ${v} messages` }));
      if (key === "to") return "me".startsWith(val) ? [{ label: "to:me", insert: "to:me", itemKind: "value", detail: "mentions of you" }] : [];
      if (key === "on") return (["today", "yesterday"] as const).filter((v) => v.startsWith(val)).map((v) => ({ label: `on:${v}`, insert: `on:${v}`, itemKind: "value", detail: `UTC ${v}` }));
      if (key === "in") return channelItems(val.replace(/^#/, ""), "in:#");
      const me = (key === "from" || key === "mentions") && "me".startsWith(val) ? [{ label: `${key}:me`, insert: `${key}:me`, itemKind: "member" as const, detail: "you" }] : [];
      return [...me, ...memberItems(val.replace(/^@/, ""), `${key}:@`)];
    }
    return [];
  }

  const def = (source.commands ?? []).find((c) => c.name === cmd);
  if (!def?.args) return [];
  const schema = def.args;
  const props = schema.properties;
  const req = new Set(schema.required ?? []);
  const info = activeCommandArg(at, schema);

  const valuesFor = (name: string): CommandCompletionItem[] => {
    const p = props[name];
    if (!p) return [];
    const detail = req.has(name) ? `${name} · required` : name;
    if (p.enum) {
      return p.enum
        .map((v) => String(v))
        .filter((v) => v.toLowerCase().includes(q))
        .sort((a, b) => Number(!a.toLowerCase().startsWith(q)) - Number(!b.toLowerCase().startsWith(q)))
        .map((v) => ({ label: v, insert: quoteIfNeeded(v), itemKind: "value" as const, detail, ...(p.description ? { description: p.description } : {}) }));
    }
    if (p.type === "boolean") {
      return (["true", "false"] as const)
        .filter((v) => v.startsWith(q))
        .map((v) => ({ label: v, insert: v, itemKind: "value" as const, detail, ...(p.description ? { description: p.description } : {}) }));
    }
    return [];
  };

  if (at.arg) return info.active ? valuesFor(info.active) : [];

  const vals = info.active ? valuesFor(info.active) : [];
  const keys: CommandCompletionItem[] = info.unset
    .filter((n) => n.startsWith(q) || `${n}=`.startsWith(q))
    .map((n) => {
      const p = props[n]!;
      const typeHint = p.enum ? p.enum.join("|") : p.type;
      return {
        label: `${n}=`,
        insert: `${n}=`,
        itemKind: "parameter" as const,
        detail: req.has(n) ? `${typeHint} · required` : typeHint,
        ...(p.description ? { description: p.description } : {}),
      };
    });
  return [...vals, ...keys];
}
