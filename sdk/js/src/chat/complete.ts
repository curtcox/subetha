// Where the mentions, channel references and emoji are in a draft, with offsets: the shared
// core of the relay's lookup API (`GET /v1/chat/{ws}/complete`), the language server and editors.
// It uses the reference parser's tokenizer, so it finds exactly what parse() finds.
import { inlineAtoms, type InlineAtom } from "./markdown.ts";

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

export type CompletionKind = "mention" | "channel" | "emoji" | "command";

export interface CompletionContext {
  kind: CompletionKind;
  /** What's typed after the sigil (`gen` for `#gen`; `@acme/` and `ops` are split for `#@acme/ops`). */
  query: string;
  /** For `#@ws/name`: the workspace. */
  workspace?: string;
  /** Offsets of what a completion replaces (sigil included). */
  start: number;
  end: number;
}

/** What's being typed at `offset`, if it can be completed. */
export function completionAt(text: string, offset: number): CompletionContext | null {
  const before = text.slice(0, offset);
  if (inCode(text, offset)) return null;
  // A command: `/name` at the very start of the message.
  const cmd = /^\/([a-z][a-z0-9_-]*)?$/.exec(before);
  if (cmd) return { kind: "command", query: cmd[1] ?? "", start: 0, end: offset + wordAfter(text, offset) };
  const m = /(^|[^\w@.#&/\\])(@[A-Za-z0-9-]*|#@([a-z0-9-]+)\/([A-Za-z0-9_-]*)|#@[a-z0-9-]*|#[A-Za-z][A-Za-z0-9_-]*|#|:[a-z0-9_+-]{1,64})$/.exec(before);
  if (!m) return null;
  const start = offset - m[2]!.length;
  const end = offset + wordAfter(text, offset);
  const t = m[2]!;
  if (t[0] === "@") return { kind: "mention", query: t.slice(1).toLowerCase(), start, end };
  if (t[0] === ":") return { kind: "emoji", query: t.slice(1), start, end: text[end] === ":" ? end + 1 : end };
  if (m[3] !== undefined) return { kind: "channel", query: (m[4] ?? "").toLowerCase(), workspace: m[3], start, end };
  if (t.startsWith("#@")) return null; // still typing the workspace
  return { kind: "channel", query: t.slice(1).toLowerCase(), start, end };
}

const wordAfter = (text: string, offset: number) => /^[A-Za-z0-9_+-]*/.exec(text.slice(offset))![0].length;
