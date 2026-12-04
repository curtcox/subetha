// SubEtha Markdown → HTML, for places that need markup rather than a live renderer: feeds
// (RSS/Atom/JSON Feed content), email and exports. Everything from the message is escaped;
// links are only http(s), mailto or permalinks (spec/chat.md §4.3).
import { parse, type Block, type Inline } from "./markdown.ts";
import { emojiForShortcode } from "./emoji.ts";

export interface HtmlOptions {
  /** Site origin for permalinks (`https://subetha.us`). Channel references link there. */
  base: string;
  /** The workspace the message is in (references without `@ws` point here). */
  workspace: string;
  /** Custom emoji: shortcode → image URL. They win over system emoji. */
  emoji?: Record<string, string>;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Escapes text for HTML element content and attribute values. */
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

const SAFE = /^(?:https?:\/\/|mailto:)/i;

function href(url: string, o: HtmlOptions): string | null {
  if (SAFE.test(url)) return url;
  const m = /^subetha:@([a-z0-9-]+)\/c_([a-z0-9_-]+)(?:#([0-9A-Za-z]{26}))?$/i.exec(url);
  return m ? chan(o, m[1]!.toLowerCase(), m[2]!.toLowerCase(), m[3]?.toUpperCase()) : null;
}
const chan = (o: HtmlOptions, ws: string, name: string, id?: string) => `${o.base.replace(/\/+$/, "")}/chat/@${ws}/${name}${id ? `/${id}` : ""}`;
const a = (url: string, inner: string) => `<a href="${escapeHtml(url)}">${inner}</a>`;

function inline(ns: Inline[], o: HtmlOptions): string {
  return ns.map((n) => {
    switch (n.type) {
      case "text": return escapeHtml(n.text);
      case "strong": return `<strong>${inline(n.children, o)}</strong>`;
      case "em": return `<em>${inline(n.children, o)}</em>`;
      case "strike": return `<s>${inline(n.children, o)}</s>`;
      case "code": return `<code>${escapeHtml(n.text)}</code>`;
      case "link": { const u = href(n.url, o); const t = inline(n.children, o); return u ? a(u, t) : t; }
      case "autolink": { const u = href(n.url, o); return u ? a(u, escapeHtml(n.url)) : escapeHtml(n.url); }
      case "mention": return `<b>@${escapeHtml(n.handle)}</b>`;
      case "channel": return a(chan(o, n.workspace ?? o.workspace, n.name), `#${n.workspace ? `@${escapeHtml(n.workspace)}/` : ""}${escapeHtml(n.name)}`);
      case "message_ref": return a(chan(o, n.workspace ?? o.workspace, n.channel, n.id.toUpperCase()), `#${n.workspace ? `@${escapeHtml(n.workspace)}/` : ""}${escapeHtml(n.channel)} › message`);
      case "emoji": {
        const custom = o.emoji?.[n.name];
        if (custom && SAFE.test(custom)) return `<img src="${escapeHtml(custom)}" alt=":${escapeHtml(n.name)}:" width="20" height="20">`;
        return emojiForShortcode(n.name)?.emoji ?? `:${escapeHtml(n.name)}:`;
      }
      case "break": return "<br>";
    }
  }).join("");
}

function blocks(bs: Block[], o: HtmlOptions): string {
  return bs.map((b) => {
    switch (b.type) {
      case "paragraph": return `<p>${inline(b.children, o)}</p>`;
      case "code_block": return `<pre><code${b.lang ? ` class="language-${escapeHtml(b.lang)}"` : ""}>${escapeHtml(b.text)}</code></pre>`;
      case "quote": return `<blockquote>${blocks(b.children, o)}</blockquote>`;
      case "list": {
        const items = b.items.map((it) => `<li>${inline(it, o)}</li>`).join("");
        return b.ordered ? `<ol${b.start !== undefined && b.start !== 1 ? ` start="${b.start}"` : ""}>${items}</ol>` : `<ul>${items}</ul>`;
      }
    }
  }).join("");
}

/** A message's SubEtha Markdown as HTML. */
export function markdownToHtml(source: string, o: HtmlOptions): string {
  return blocks(parse(source).children, o);
}
