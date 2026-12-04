// SubEtha Markdown (`text/x-subetha-markdown`, spec/chat.md §4): a small, line-based dialect
// that is easy to reproduce exactly in any language. This file is the reference implementation;
// spec/vectors/chat/markdown.json pins its output.

export type Inline =
  | { type: "text"; text: string }
  | { type: "strong" | "em" | "strike"; children: Inline[] }
  | { type: "code"; text: string }
  | { type: "link"; url: string; children: Inline[] }
  | { type: "autolink"; url: string }
  | { type: "mention"; handle: string }
  | { type: "channel"; workspace?: string; name: string }
  | { type: "message_ref"; workspace?: string; channel: string; id: string }
  | { type: "emoji"; name: string }
  | { type: "break" };

export type Block =
  | { type: "paragraph"; children: Inline[] }
  | { type: "code_block"; lang?: string; text: string }
  | { type: "quote"; children: Block[] }
  | { type: "list"; ordered: boolean; start?: number; items: Inline[][] };

export interface Doc { type: "doc"; children: Block[] }

/** Handles as written in mentions, case-folded (spec §1.2 handle grammar). */
const HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?/;
/** Channel names: start with a letter, so `#123` (an issue number) stays text. */
const CHANNEL = /^[A-Za-z](?:[A-Za-z0-9_-]{0,60}[A-Za-z0-9])?/;
const ULID = /^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}/;
const SHORTCODE = /^[a-z0-9_+-]{1,64}$/;
const LINK_SCHEMES = /^(?:https?:\/\/|mailto:|subetha:)/i;
const MAX_URL = 2048;
const MAX_QUOTE_DEPTH = 4;

const isAlnum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c);
const isWordChar = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9_]$/.test(c);
const isSpace = (c: string | undefined) => c === undefined || /^\s$/u.test(c);
const isAsciiPunct = (c: string | undefined) => c !== undefined && /^[!-/:-@[-`{-~]$/.test(c);

// ---------------------------------------------------------------- blocks

const FENCE_OPEN = /^ {0,3}```([A-Za-z0-9_+.#-]{0,32})[ \t]*$/;
const FENCE_CLOSE = /^ {0,3}```[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const BULLET = /^ {0,3}[-*+][ \t]+(.*)$/;
const ORDERED = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/;
const isBlank = (l: string) => /^[ \t]*$/.test(l);

/** Parses a message into blocks. Never throws. */
export function parse(source: string): Doc {
  return { type: "doc", children: parseBlocks(source.replace(/\r\n?/g, "\n").split("\n"), 0) };
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isBlank(line)) { i++; continue; }
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence (or past the end)
      out.push(fence[1] ? { type: "code_block", lang: fence[1], text: body.join("\n") } : { type: "code_block", text: body.join("\n") });
      continue;
    }
    if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(lines[i++]!.replace(QUOTE, ""));
      out.push({ type: "quote", children: parseBlocks(inner, depth + 1) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    if (bullet || ordered) {
      const isOrdered = !!ordered;
      const re = isOrdered ? ORDERED : BULLET;
      const items: Inline[][] = [];
      const start = ordered ? Number(ordered[1]) : undefined;
      let m: RegExpExecArray | null;
      while (i < lines.length && (m = re.exec(lines[i]!))) {
        items.push(parseInline(isOrdered ? m[2]! : m[1]!));
        i++;
      }
      out.push(isOrdered ? { type: "list", ordered: true, start: start!, items } : { type: "list", ordered: false, items });
      continue;
    }
    // Paragraph: until a blank line or the start of another block. Newlines are line breaks.
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i]!;
      if (isBlank(l) || FENCE_OPEN.test(l) || (depth < MAX_QUOTE_DEPTH && QUOTE.test(l)) || BULLET.test(l) || ORDERED.test(l)) break;
      para.push(l);
      i++;
    }
    const children: Inline[] = [];
    para.forEach((l, n) => {
      if (n > 0) children.push({ type: "break" });
      children.push(...parseInline(l.replace(/^[ \t]+|[ \t]+$/g, "")));
    });
    out.push({ type: "paragraph", children: mergeText(children) });
  }
  return out;
}

// ---------------------------------------------------------------- inlines

type Delim = "*" | "**" | "_" | "~~";
type Tok =
  | { k: "node"; node: Inline; at?: number; end?: number }
  | { k: "text"; s: string }
  | { k: "delim"; d: Delim; open: boolean; close: boolean };

const WRAP: Record<Delim, "strong" | "em" | "strike"> = { "**": "strong", "*": "em", _: "em", "~~": "strike" };

/** Parses one line of inline content. */
export function parseInline(line: string, inLink = false): Inline[] {
  return mergeText(resolveEmphasis(tokenize(line, inLink)));
}

/** An inline atom (code, link, autolink, mention, reference, emoji) and its offsets in the line. */
export interface InlineAtom { node: Inline; start: number; end: number }

/**
 * The atoms of one line, with offsets: what editors and the language server underline, complete
 * and link. Inside a link's text only code and emoji are atoms (they come after the link itself).
 */
export function inlineAtoms(line: string, inLink = false): InlineAtom[] {
  const out: InlineAtom[] = [];
  for (const t of tokenize(line, inLink)) {
    if (t.k !== "node" || t.at === undefined) continue;
    out.push({ node: t.node, start: t.at, end: t.end! });
    if (t.node.type === "link") {
      const from = t.at + 1;
      for (const a of inlineAtoms(line.slice(from, from + linkTextLength(line, t.at)), true)) out.push({ node: a.node, start: a.start + from, end: a.end + from });
    }
  }
  return out;
}

function linkTextLength(s: string, i: number): number {
  let j = i + 1;
  while (j < s.length && s[j] !== "]") j += s[j] === "\\" && j + 1 < s.length ? 2 : 1;
  return j - i - 1;
}

/** Pass 1: atoms (escapes, code, links, autolinks, mentions, references, emoji), delimiters, text. */
function tokenize(s: string, inLink: boolean): Tok[] {
  const toks: Tok[] = [];
  const text = (t: string) => {
    const last = toks[toks.length - 1];
    if (last?.k === "text") last.s += t;
    else toks.push({ k: "text", s: t });
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    const prev = i > 0 ? s[i - 1] : undefined;
    // Escapes: a backslash before ASCII punctuation makes it literal.
    if (c === "\\" && isAsciiPunct(s[i + 1])) { text(s[i + 1]!); i += 2; continue; }
    // Code spans: a run of N backticks closed by the next run of exactly N.
    if (c === "`") {
      let n = 0;
      while (s[i + n] === "`") n++;
      const close = findBacktickRun(s, i + n, n);
      if (close >= 0) { toks.push({ k: "node", node: { type: "code", text: s.slice(i + n, close) }, at: i, end: close + n }); i = close + n; }
      else { text(s.slice(i, i + n)); i += n; }
      continue;
    }
    if (!inLink) {
      // [text](url)
      if (c === "[") {
        const link = matchLink(s, i);
        if (link) { toks.push({ k: "node", node: { type: "link", url: link.url, children: parseInline(link.text, true) }, at: i, end: link.end }); i = link.end; continue; }
      }
      // Bare http(s) URLs at a word boundary.
      if ((c === "h" || c === "H") && !isAlnum(prev)) {
        const auto = matchAutolink(s, i);
        if (auto) { toks.push({ k: "node", node: { type: "autolink", url: auto }, at: i, end: i + auto.length }); i += auto.length; continue; }
      }
      if (c === "@" && !isWordChar(prev) && prev !== "@" && prev !== "." && prev !== "#") {
        const m = HANDLE.exec(s.slice(i + 1));
        if (m && !isWordChar(s[i + 1 + m[0].length]) && s[i + 1 + m[0].length] !== "@") {
          toks.push({ k: "node", node: { type: "mention", handle: m[0].toLowerCase() }, at: i, end: i + 1 + m[0].length });
          i += 1 + m[0].length;
          continue;
        }
      }
      if (c === "#" && !isWordChar(prev) && prev !== "&" && prev !== "#" && prev !== "/") {
        const ref = matchRef(s, i);
        if (ref) { toks.push({ k: "node", node: ref.node, at: i, end: ref.end }); i = ref.end; continue; }
      }
    }
    if (c === ":" && !isAlnum(prev)) {
      const end = s.indexOf(":", i + 1);
      if (end > i + 1) {
        const name = s.slice(i + 1, end);
        if (SHORTCODE.test(name) && !/^\d+$/.test(name)) { toks.push({ k: "node", node: { type: "emoji", name }, at: i, end: end + 1 }); i = end + 1; continue; }
      }
    }
    // Emphasis delimiters.
    if (c === "*" || c === "_" || c === "~") {
      let n = 0;
      while (s[i + n] === c) n++;
      const d = c === "*" ? (n === 1 ? "*" : n === 2 ? "**" : null) : c === "_" ? (n === 1 ? "_" : null) : n === 2 ? "~~" : null;
      if (d) {
        const before = prev;
        const after = s[i + n];
        // Delimiters work at word boundaries only, so `2*3*4`, `snake_case` and `a~~b` stay text.
        const open = !isSpace(after) && !isAlnum(before);
        const close = !isSpace(before) && !isAlnum(after);
        if (open || close) { toks.push({ k: "delim", d, open, close }); i += n; continue; }
      }
      text(s.slice(i, i + n));
      i += n;
      continue;
    }
    // Plain text up to the next character that could start something.
    let j = i + 1;
    while (j < s.length && !"\\`[hH@#:*_~".includes(s[j]!)) j++;
    text(s.slice(i, j));
    i = j;
  }
  return toks;
}

function findBacktickRun(s: string, from: number, n: number): number {
  let i = from;
  while (i < s.length) {
    if (s[i] === "`") {
      let m = 0;
      while (s[i + m] === "`") m++;
      if (m === n) return i;
      i += m;
    } else i++;
  }
  return -1;
}

function matchLink(s: string, i: number): { text: string; url: string; end: number } | null {
  // Link text runs to the first unescaped `]`; `[` and code spans are not special inside it.
  let j = i + 1;
  while (j < s.length && s[j] !== "]") j += s[j] === "\\" && j + 1 < s.length ? 2 : 1;
  if (j >= s.length || j === i + 1 || s[j + 1] !== "(") return null;
  const close = s.indexOf(")", j + 2);
  if (close < 0) return null;
  const url = s.slice(j + 2, close);
  if (!url || url.length > MAX_URL || /\s/.test(url) || !LINK_SCHEMES.test(url)) return null;
  return { text: s.slice(i + 1, j), url, end: close + 1 };
}

function matchAutolink(s: string, i: number): string | null {
  const m = /^https?:\/\/[^\s<>]+/i.exec(s.slice(i));
  if (!m) return null;
  let url = m[0];
  // Trailing punctuation belongs to the sentence; a `)` only if it is unbalanced.
  for (;;) {
    const last = url[url.length - 1]!;
    if (".,:;!?'\"".includes(last)) { url = url.slice(0, -1); continue; }
    if (last === ")" && (url.match(/\)/g)!.length > (url.match(/\(/g)?.length ?? 0))) { url = url.slice(0, -1); continue; }
    break;
  }
  if (/^https?:\/\/$/i.test(url) || url.length > MAX_URL) return null;
  return url;
}

/** `#name`, `#@ws/name`, `#name/ULID`, `#@ws/name/ULID`. `#@ws@host/…` is reserved and stays text. */
function matchRef(s: string, i: number): { node: Inline; end: number } | null {
  let j = i + 1;
  let workspace: string | undefined;
  if (s[j] === "@") {
    const h = HANDLE.exec(s.slice(j + 1));
    if (!h || s[j + 1 + h[0].length] !== "/") return null;
    workspace = h[0].toLowerCase();
    j += 2 + h[0].length;
  }
  const ch = CHANNEL.exec(s.slice(j));
  if (!ch) return null;
  const name = ch[0].toLowerCase();
  j += ch[0].length;
  if (s[j] === "/") {
    const id = ULID.exec(s.slice(j + 1));
    if (id && !isWordChar(s[j + 1 + 26])) {
      const node: Inline = workspace ? { type: "message_ref", workspace, channel: name, id: id[0].toUpperCase() } : { type: "message_ref", channel: name, id: id[0].toUpperCase() };
      return { node, end: j + 27 };
    }
  }
  if (isWordChar(s[j])) return null;
  return { node: workspace ? { type: "channel", workspace, name } : { type: "channel", name }, end: j };
}

/** Pass 2: matches emphasis delimiters with a stack, innermost first. Unmatched ones are text. */
function resolveEmphasis(toks: Tok[]): Inline[] {
  type Item = Tok | { k: "node"; node: Inline };
  const out: Item[] = [];
  const openers: number[] = []; // indexes into out of delimiters that can open
  for (const t of toks) {
    if (t.k !== "delim") { out.push(t); continue; }
    if (t.close) {
      let o = openers.length - 1;
      while (o >= 0 && (out[openers[o]!] as { d: Delim }).d !== t.d) o--;
      if (o >= 0 && openers[o]! < out.length - 1) {
        const at = openers[o]!;
        const inner = out.splice(at + 1);
        out.pop(); // the opener
        openers.length = o; // openers inside are dropped and become text
        out.push({ k: "node", node: { type: WRAP[t.d], children: mergeText(toInline(inner)) } });
        continue;
      }
    }
    if (t.open) { openers.push(out.length); out.push(t); }
    else out.push({ k: "text", s: t.d });
  }
  return toInline(out);
}

function toInline(items: (Tok | { k: "node"; node: Inline })[]): Inline[] {
  return items.map((t) => (t.k === "node" ? t.node : t.k === "text" ? { type: "text", text: t.s } : { type: "text", text: t.d }));
}

function mergeText(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const n of nodes) {
    const last = out[out.length - 1];
    if (n.type === "text" && last?.type === "text") last.text += n.text;
    else if (n.type !== "text" || n.text !== "") out.push(n.type === "text" ? { ...n } : n);
  }
  return out;
}

// ---------------------------------------------------------------- uses

export interface Refs {
  /** Mentioned handles, sorted and unique (`here`, `channel` and `everyone` included). */
  mentions: string[];
  /** Referenced channels as `name` or `@ws/name`, sorted and unique (message refs included). */
  channels: string[];
  /** Referenced messages as `name/ID` or `@ws/name/ID`, sorted and unique. */
  messages: string[];
  /** Emoji shortcodes used, sorted and unique. */
  emoji: string[];
}

/** Everything a message refers to. The relay uses `mentions` to check `chat.mentions`. */
export function extractRefs(doc: Doc): Refs {
  const m = new Set<string>(), c = new Set<string>(), msg = new Set<string>(), e = new Set<string>();
  const ch = (ws: string | undefined, name: string) => (ws ? `@${ws}/${name}` : name);
  const walkInline = (ns: Inline[]) => {
    for (const n of ns) {
      if (n.type === "mention") m.add(n.handle);
      else if (n.type === "channel") c.add(ch(n.workspace, n.name));
      else if (n.type === "message_ref") { c.add(ch(n.workspace, n.channel)); msg.add(`${ch(n.workspace, n.channel)}/${n.id}`); }
      else if (n.type === "emoji") e.add(n.name);
      else if ("children" in n) walkInline(n.children);
    }
  };
  const walk = (bs: Block[]) => {
    for (const b of bs) {
      if (b.type === "paragraph") walkInline(b.children);
      else if (b.type === "quote") walk(b.children);
      else if (b.type === "list") b.items.forEach(walkInline);
    }
  };
  walk(doc.children);
  const sorted = (s: Set<string>) => [...s].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { mentions: sorted(m), channels: sorted(c), messages: sorted(msg), emoji: sorted(e) };
}

/** The `chat.mentions` a message should carry (spec/chat.md §3.2). */
export function mentionsOf(source: string): string[] {
  return extractRefs(parse(source)).mentions;
}

/** Plain text for transports without formatting (SMS, push, email subjects). */
export function toPlainText(doc: Doc): string {
  const inl = (ns: Inline[]): string => ns.map((n) => {
    switch (n.type) {
      case "text": return n.text;
      case "code": return n.text;
      case "break": return "\n";
      case "strong": case "em": case "strike": return inl(n.children);
      case "link": { const t = inl(n.children); return t === n.url ? t : `${t} (${n.url})`; }
      case "autolink": return n.url;
      case "mention": return `@${n.handle}`;
      case "channel": return n.workspace ? `#@${n.workspace}/${n.name}` : `#${n.name}`;
      case "message_ref": return n.workspace ? `#@${n.workspace}/${n.channel}/${n.id}` : `#${n.channel}/${n.id}`;
      case "emoji": return `:${n.name}:`;
    }
  }).join("");
  const blk = (bs: Block[], prefix: string): string[] => bs.flatMap((b) => {
    switch (b.type) {
      case "paragraph": return inl(b.children).split("\n").map((l) => prefix + l);
      case "code_block": return b.text.split("\n").map((l) => prefix + l);
      case "quote": return blk(b.children, prefix + "> ");
      case "list": return b.items.map((it, n) => `${prefix}${b.ordered ? `${(b.start ?? 1) + n}.` : "-"} ${inl(it)}`);
    }
  });
  const paras = doc.children.map((b) => blk([b], "").join("\n"));
  return paras.join("\n\n");
}
