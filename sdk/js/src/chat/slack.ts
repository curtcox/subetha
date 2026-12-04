// Slack message payloads → SubEtha Markdown (spec/chat.md §9.2). Incoming webhooks accept what a
// Slack incoming webhook accepts, unchanged: `text` in Slack's mrkdwn, Block Kit `blocks` and
// legacy `attachments`. Shared by the relay, bridges and anything that relays Slack-shaped text.

/** A Slack message payload (the fields SubEtha reads; the rest is ignored). */
export interface SlackPayload {
  text?: string;
  /** `false`: `text` is plain, not mrkdwn. */
  mrkdwn?: boolean;
  blocks?: unknown[];
  attachments?: unknown[];
  thread_ts?: string;
  username?: string;
  icon_emoji?: string;
  icon_url?: string;
  [k: string]: unknown;
}

const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const CHANNEL = /^[a-z](?:[a-z0-9_-]{0,60}[a-z0-9])?$/;
const SAFE_URL = /^(?:https?:\/\/|mailto:)[^\s<>]+$/i;

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** Escapes text so SubEtha Markdown shows it as written. */
export function escapeMarkdown(s: string): string {
  return s
    .replace(/[\\`*_~[\]]|@(?=[A-Za-z0-9])|#(?=[A-Za-z@])|:(?=[a-z0-9_+-]{1,64}:)/g, (c) => `\\${c}`)
    // Line starts that would open a quote, list or code block.
    .replace(/^( {0,3})(>|[-+](?=[ \t])|\d{1,9}(?=[.)][ \t]))/gm, (_, sp: string, c: string) => (/^\d/.test(c) ? `${sp}${c}\\` : `${sp}\\${c}`));
}
const escLabel = (s: string) => s.replace(/[\\[\]]/g, (c) => `\\${c}`);

/** One `<…>` token of Slack text. */
function token(inner: string): string {
  const bar = inner.indexOf("|");
  const target = bar >= 0 ? inner.slice(0, bar) : inner;
  const label = bar >= 0 ? decode(inner.slice(bar + 1)) : "";
  if (target.startsWith("@")) {
    // A Slack user id means nothing here: its label names the member, or it stays inert text.
    const named = label.replace(/^@/, "").toLowerCase();
    if (label && HANDLE.test(named)) return `@${named}`;
    const id = target.slice(1);
    return HANDLE.test(id) ? `@${id}` : `\\@${escapeMarkdown(label || id)}`;
  }
  if (target.startsWith("#")) {
    const named = (label || target.slice(1)).replace(/^#/, "").toLowerCase();
    return CHANNEL.test(named) && (label || /^[a-z]/.test(target.slice(1))) ? `#${named}` : `\\#${escapeMarkdown(label || target.slice(1))}`;
  }
  if (target.startsWith("!")) {
    const kw = target.slice(1).split("^")[0]!;
    if (kw === "here" || kw === "channel" || kw === "everyone") return `@${kw}`;
    // Dates, user groups and the rest: their fallback label.
    return escapeMarkdown(label || kw);
  }
  const url = decode(target);
  if (!SAFE_URL.test(url)) return escapeMarkdown(label || url);
  const text = label || url;
  return text === url ? url : `[${escLabel(convertInline(text, false))}](${url})`;
}

/** Slack inline mrkdwn (no code) → SubEtha Markdown. */
function convertInline(s: string, tokens = true): string {
  let out = tokens ? s.replace(/<([^<>\n]+)>/g, (_, inner: string) => `\u0000${token(inner)}\u0001`) : s;
  // Slack bold is one asterisk and strike one tilde, at word boundaries.
  out = out.replace(/(^|[\s(["'_~\u0001])\*(?=\S)([^*\n]*?[^\s*])\*(?=$|[\s)\]}.,;:!?'"_~\u0000])/g, "$1**$2**");
  out = out.replace(/(^|[\s(["'_*\u0001])~(?=\S)([^~\n]*?[^\s~])~(?=$|[\s)\]}.,;:!?'"_*\u0000])/g, "$1~~$2~~");
  // Text outside tokens: Slack escapes only &, < and >.
  return out.split(/(\u0000[^\u0001]*\u0001)/).map((part) => (part.startsWith("\u0000") ? part.slice(1, -1) : decode(part))).join("");
}

/** Slack mrkdwn → SubEtha Markdown. Code spans and blocks are kept as code. */
export function mrkdwnToMarkdown(text: string): string {
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`)/);
  return parts.map((p) => {
    if (p.startsWith("```") && p.length >= 6) {
      const body = decode(p.slice(3, -3)).replace(/^\n|\n$/g, "");
      return body.includes("\n") ? `\n\`\`\`\n${body}\n\`\`\`\n` : `\`${body.replace(/`/g, "'")}\``;
    }
    if (p.startsWith("`") && p.endsWith("`") && p.length > 2) return decode(p);
    return convertInline(p);
  }).join("").replace(/^\n+|\n+$/g, "");
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** A Block Kit text object: mrkdwn or plain_text. */
function textObj(t: unknown): string {
  if (!isObj(t)) return "";
  const s = str(t.text);
  return t.type === "plain_text" ? escapeMarkdown(s) : mrkdwnToMarkdown(s);
}

/** Block Kit rich_text elements (the composer's format) → SubEtha Markdown. */
function richInline(els: unknown): string {
  if (!Array.isArray(els)) return "";
  return els.map((e) => {
    if (!isObj(e)) return "";
    const style = isObj(e.style) ? e.style : {};
    let s = "";
    switch (e.type) {
      case "text": s = escapeMarkdown(str(e.text)); break;
      case "link": { const url = str(e.url); s = SAFE_URL.test(url) ? (e.text ? `[${(escapeMarkdown(str(e.text)))}](${url})` : url) : escapeMarkdown(str(e.text) || url); break; }
      case "emoji": s = /^[a-z0-9_+-]{1,64}$/.test(str(e.name)) ? `:${str(e.name)}:` : ""; break;
      case "user": s = token(`@${str(e.user_id)}`); break;
      case "channel": s = token(`#${str(e.channel_id)}`); break;
      case "broadcast": s = token(`!${str(e.range)}`); break;
      default: s = escapeMarkdown(str(e.text));
    }
    if (!s.trim()) return s;
    if (style.code) return `\`${str(e.text).replace(/`/g, "'")}\``;
    if (style.bold) s = `**${s}**`;
    if (style.italic) s = `_${s}_`;
    if (style.strike) s = `~~${s}~~`;
    return s;
  }).join("");
}

function richText(els: unknown): string[] {
  if (!Array.isArray(els)) return [];
  return els.flatMap((e): string[] => {
    if (!isObj(e)) return [];
    if (e.type === "rich_text_section") return [richInline(e.elements)];
    if (e.type === "rich_text_preformatted") return [`\`\`\`\n${(Array.isArray(e.elements) ? e.elements : []).map((x) => (isObj(x) ? str(x.text) || str(x.url) : "")).join("")}\n\`\`\``];
    if (e.type === "rich_text_quote") return [richInline(e.elements).split("\n").map((l) => `> ${l}`).join("\n")];
    if (e.type === "rich_text_list") {
      const items = (Array.isArray(e.elements) ? e.elements : []).map((x) => (isObj(x) ? richInline(x.elements) : ""));
      return [items.map((it, i) => (e.style === "ordered" ? `${i + 1}. ${it}` : `- ${it}`)).join("\n")];
    }
    return [];
  });
}

/** Block Kit blocks → paragraphs of SubEtha Markdown. */
export function blocksToMarkdown(blocks: unknown[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (!isObj(b)) continue;
    switch (b.type) {
      case "header": { const t = isObj(b.text) ? str(b.text.text) : ""; if (t) out.push(`**${escapeMarkdown(t)}**`); break; }
      case "section": {
        const parts: string[] = [];
        if (b.text) parts.push(textObj(b.text));
        if (Array.isArray(b.fields)) parts.push(b.fields.map(textObj).filter(Boolean).join("\n"));
        if (isObj(b.accessory) && b.accessory.type === "image" && SAFE_URL.test(str(b.accessory.image_url))) parts.push(`[${(escapeMarkdown(str(b.accessory.alt_text) || "image"))}](${str(b.accessory.image_url)})`);
        const t = parts.filter(Boolean).join("\n");
        if (t) out.push(t);
        break;
      }
      case "context": {
        const els = Array.isArray(b.elements) ? b.elements : [];
        const t = els.map((e) => (isObj(e) && e.type === "image" ? escapeMarkdown(str(e.alt_text)) : textObj(e))).filter(Boolean).join(" · ");
        if (t) out.push(`_${t}_`);
        break;
      }
      case "divider": out.push("---"); break;
      case "image": {
        const url = str(b.image_url);
        const label = isObj(b.title) ? str(b.title.text) : str(b.alt_text) || "image";
        if (SAFE_URL.test(url)) out.push(`[${(escapeMarkdown(label))}](${url})`);
        break;
      }
      case "rich_text": out.push(...richText(b.elements)); break;
      case "actions": case "input": break; // interactive: nothing to show
      default: if (b.text) out.push(textObj(b.text));
    }
  }
  return out.filter((x) => x.trim()).join("\n\n");
}

/** Legacy attachments → paragraphs. `mrkdwn_in` says which fields are mrkdwn (Slack's default: text, pretext and fields are). */
export function attachmentsToMarkdown(attachments: unknown[]): string {
  const out: string[] = [];
  for (const a of attachments) {
    if (!isObj(a)) continue;
    const md = (field: string, v: string) => (!Array.isArray(a.mrkdwn_in) || a.mrkdwn_in.includes(field) ? mrkdwnToMarkdown(v) : escapeMarkdown(v));
    const lines: string[] = [];
    if (str(a.pretext)) out.push(md("pretext", str(a.pretext)));
    if (str(a.author_name)) lines.push(`_${escapeMarkdown(str(a.author_name))}_`);
    if (str(a.title)) {
      const t = (escapeMarkdown(str(a.title)));
      lines.push(SAFE_URL.test(str(a.title_link)) ? `**[${t}](${str(a.title_link)})**` : `**${t}**`);
    }
    if (str(a.text)) lines.push(md("text", str(a.text)));
    if (Array.isArray(a.fields)) {
      for (const f of a.fields) if (isObj(f) && (str(f.title) || str(f.value))) lines.push(`**${escapeMarkdown(str(f.title))}**${str(f.title) && str(f.value) ? ": " : ""}${md("fields", str(f.value))}`);
    }
    if (Array.isArray(a.blocks)) { const b = blocksToMarkdown(a.blocks); if (b) lines.push(b); }
    if (SAFE_URL.test(str(a.image_url))) lines.push(`[image](${str(a.image_url)})`);
    if (str(a.footer)) lines.push(`_${md("footer", str(a.footer))}_`);
    if (!lines.length && str(a.fallback)) lines.push(escapeMarkdown(str(a.fallback)));
    if (lines.length) out.push(lines.join("\n"));
  }
  return out.filter((x) => x.trim()).join("\n\n");
}

/**
 * A Slack message payload as a SubEtha post: Markdown from `blocks` (where Slack shows them
 * instead of `text`) or `text`, then any legacy `attachments`. Null when it has nothing to show.
 */
export function slackToMarkdown(p: SlackPayload): { message: string; content_type: "text/x-subetha-markdown" } | null {
  const parts: string[] = [];
  const blocks = Array.isArray(p.blocks) && p.blocks.length ? blocksToMarkdown(p.blocks) : "";
  if (blocks) parts.push(blocks);
  else if (typeof p.text === "string" && p.text.trim()) parts.push(p.mrkdwn === false ? escapeMarkdown(decode(p.text)) : mrkdwnToMarkdown(p.text));
  if (Array.isArray(p.attachments) && p.attachments.length) {
    const a = attachmentsToMarkdown(p.attachments);
    if (a) parts.push(a);
  }
  const message = parts.join("\n\n").trim();
  return message ? { message, content_type: "text/x-subetha-markdown" } : null;
}
