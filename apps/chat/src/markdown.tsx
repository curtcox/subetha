// Renders SubEtha Markdown (spec/chat.md §4) with the SDK's reference parser. Text is always
// rendered as text nodes, so nothing in a message becomes HTML (§4.3).
import type { ComponentChildren } from "preact";
import { parse, type Block, type Inline } from "@subetha/sdk/chat";
import { EMOJI } from "./emoji.ts";
import { internalRoute, routePath } from "./route.ts";

export interface RenderContext {
  /** The workspace the message is in (references without `@ws` point here). */
  ws: string;
  /** Channels the viewer can see in `ws`: name → private. Others render as "private channel". */
  channels: Map<string, boolean>;
  /** Handles in `ws` (to style known mentions), and the viewer's own handle. */
  handles: Set<string>;
  self?: string;
  origin: string;
}

const KEYWORDS = new Set(["here", "channel", "everyone"]);

function channelChip(ctx: RenderContext, name: string, ws: string | undefined, id: string | undefined, key: number) {
  const workspace = ws ?? ctx.ws;
  const known = workspace !== ctx.ws || ctx.channels.has(name);
  const href = routePath({ view: "room", ws: workspace, room: { channel: name }, ...(id ? { id } : {}) });
  const label = known ? `#${ws ? `@${ws}/` : ""}${name}` : "private channel";
  const lock = known && workspace === ctx.ws && ctx.channels.get(name) ? "🔒 " : "";
  return (
    <a key={key} class={`chip${known ? "" : " unknown"}${id ? " ref" : ""}`} href={href} title={id ? `Message in #${name}` : undefined}>
      {lock}{label}{id ? <span class="chip-msg"> › message</span> : null}
    </a>
  );
}

function link(ctx: RenderContext, url: string, children: ComponentChildren, key: number) {
  if (/^subetha:/i.test(url)) {
    // subetha:@ws/c_channel#ID (spec §7): link into this app.
    const m = /^subetha:@([a-z0-9-]+)\/c_([a-z0-9_-]+)(?:#([0-9A-Za-z]{26}))?$/i.exec(url);
    if (!m) return <span key={key}>{children}</span>;
    return <a key={key} href={routePath({ view: "room", ws: m[1]!.toLowerCase(), room: { channel: m[2]!.toLowerCase() }, ...(m[3] ? { id: m[3].toUpperCase() } : {}) })}>{children}</a>;
  }
  if (internalRoute(url, ctx.origin)) return <a key={key} href={url}>{children}</a>;
  return <a key={key} href={url} target="_blank" rel="noopener noreferrer nofollow">{children}</a>;
}

function inlines(ctx: RenderContext, nodes: Inline[]): ComponentChildren[] {
  return nodes.map((n, i) => {
    switch (n.type) {
      case "text": return n.text;
      case "strong": return <strong key={i}>{inlines(ctx, n.children)}</strong>;
      case "em": return <em key={i}>{inlines(ctx, n.children)}</em>;
      case "strike": return <s key={i}>{inlines(ctx, n.children)}</s>;
      case "code": return <code key={i}>{n.text}</code>;
      case "link": return link(ctx, n.url, inlines(ctx, n.children), i);
      case "autolink": return link(ctx, n.url, n.url, i);
      case "mention": {
        const cls = `mention${n.handle === ctx.self || KEYWORDS.has(n.handle) ? " me" : ""}${ctx.handles.has(n.handle) || KEYWORDS.has(n.handle) ? "" : " unknown"}`;
        return <span key={i} class={cls}>@{n.handle}</span>;
      }
      case "channel": return channelChip(ctx, n.name, n.workspace, undefined, i);
      case "message_ref": return channelChip(ctx, n.channel, n.workspace, n.id, i);
      case "emoji": {
        const e = EMOJI[n.name];
        return e ? <span key={i} class="emoji" title={`:${n.name}:`}>{e}</span> : `:${n.name}:`;
      }
      case "break": return <br key={i} />;
    }
  });
}

function blocks(ctx: RenderContext, nodes: Block[]): ComponentChildren[] {
  return nodes.map((b, i) => {
    switch (b.type) {
      case "paragraph": return <p key={i}>{inlines(ctx, b.children)}</p>;
      case "code_block": return <pre key={i} data-lang={b.lang}><code>{b.text}</code></pre>;
      case "quote": return <blockquote key={i}>{blocks(ctx, b.children)}</blockquote>;
      case "list": {
        const items = b.items.map((it, j) => <li key={j}>{inlines(ctx, it)}</li>);
        return b.ordered ? <ol key={i} start={b.start}>{items}</ol> : <ul key={i}>{items}</ul>;
      }
    }
  });
}

/** A message body: SubEtha Markdown, or plain text for `text/plain`. */
export function MessageBody({ text, contentType, ctx }: { text: string; contentType?: string; ctx: RenderContext }) {
  if (contentType === "text/plain") return <div class="body plain">{text}</div>;
  return <div class="body">{blocks(ctx, parse(text).children)}</div>;
}
