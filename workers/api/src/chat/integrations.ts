// Automation surfaces over REST (spec/chat.md §9, CHAT_PLAN.md §8, Phase 7): feeds of rooms,
// threads and inboxes by token; incoming webhooks that take Slack's payloads; outgoing webhooks;
// and the lookup API editors use to complete mentions, channels, emoji and commands.
import { NO_ROOM } from "./types.ts";
import type { Hono } from "hono";
import {
  CHAT_MARKDOWN, completeCommandArgs, completionAt, escapeHtml, markdownToHtml, parse, searchSystemEmoji, slackToMarkdown,
  SYSTEM_COMMAND_NAMES, SYSTEM_COMMANDS, toPlainText, type SlackPayload, type ChatMessage, type ChatSearchResult,
} from "@subetha/sdk/chat";
import { ULID_RE, type Envelope } from "@subetha/sdk/protocol";
import { audit } from "../accounts.ts";
import { actorOf, requireTopics } from "../auth.ts";
import { sha256Hex } from "../crypto.ts";
import { roomStub, topicStub, workspaceStub } from "./durable.ts";
import { chatOrigin, messageUrl, roomUrl } from "./site.ts";
import type { ResolvedFeed } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { PriceSku } from "../price-table.ts";
import type { Caller, Env } from "../types.ts";
import { FEED_FORMATS, isFeedFormat, itemTitle, renderFeed, type FeedDoc, type FeedFormat, type FeedItem } from "./feeds.ts";
import { body, requireReader, ROUTE, wsParam } from "./route-helpers.ts";
import { searchWorkspace } from "./history.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

export const FEED_ITEMS = 50;
const MAX_HOOK_BYTES = 64 * 1024;
const caller = (account: string): Caller => ({ accountId: account, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null });

/** A stored chat message as a feed item, or null if it shouldn't be in one. */
function chatItem(m: ChatMessage, f: Pick<ResolvedFeed, "workspace" | "channel" | "dm">, env: Env): FeedItem | null {
  if (m.deleted_at || m.deny?.includes("feeds") || (m.kind !== "post" && m.kind !== "reply")) return null;
  const room = f.channel ? `c_${f.channel}` : `d_${f.dm}`;
  const from = m.from as { handle?: string; name?: string } | undefined;
  const author = from?.handle ? `@${from.handle}` : undefined;
  let html: string, text: string;
  if (m.enc !== undefined) { html = "<p><em>(encrypted message)</em></p>"; text = "(encrypted message)"; }
  else if (m.content_type === "text/plain") {
    text = m.message ?? "";
    html = text ? `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>` : "";
  } else {
    text = toPlainText(parse(m.message ?? ""));
    html = markdownToHtml(m.message ?? "", { base: chatOrigin(env), workspace: f.workspace });
  }
  const files = ((m.attachments ?? []) as { name?: string }[]).map((a) => a.name ?? "file");
  if (files.length) {
    html += `<p>📎 ${files.map((n) => escapeHtml(n)).join(", ")}</p>`;
    text += `${text ? "\n" : ""}📎 ${files.join(", ")}`;
  }
  const where = f.channel ? `#${f.channel}` : "a direct message";
  return {
    // An id never changes, or readers would show every item again as new: it keeps the relay's address.
    id: messageUrl(env.BASE_URL, f.workspace, room, m.id, m.thread), url: messageUrl(chatOrigin(env), f.workspace, room, m.id, m.thread),
    title: itemTitle(text, `${author ?? "Someone"} in ${where}`), html, text,
    ...(author ? { author } : {}), published: m.time, ...(m.edited_at ? { updated: m.edited_at } : {}),
  };
}

/** A notification in a member's inbox as a feed item. */
export function inboxItem(e: Envelope, env: Env): FeedItem {
  const text = e.message ?? "";
  const by = (e.chat as { by?: string } | undefined)?.by;
  return {
    id: `${env.BASE_URL}/chat/inbox/${e.id}`, url: e.click ?? `${chatOrigin(env)}/chat/`, title: e.title ?? itemTitle(text, "Notification"),
    html: text ? `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>` : "", text,
    ...(by ? { author: `@${by}` } : {}), published: e.time ?? Math.floor(Date.now() / 1000),
  };
}

/** A search result as a feed item: its snippet, linking to the message. */
export function searchItem(r: ChatSearchResult, env: Env): FeedItem {
  const where = r.channel ? `#${r.channel}` : "a direct message";
  const author = r.from.handle ? `@${r.from.handle}` : undefined;
  let html = "", at = 0;
  for (const [a, b] of r.marks) { html += escapeHtml(r.snippet.slice(at, a)) + `<mark>${escapeHtml(r.snippet.slice(a, b))}</mark>`; at = b; }
  html += escapeHtml(r.snippet.slice(at));
  return {
    id: env.BASE_URL + r.permalink.slice(chatOrigin(env).length), url: r.permalink, title: itemTitle(r.snippet, `${author ?? "Someone"} in ${where}`),
    html: `<p>${html}</p><p>${escapeHtml(`${author ?? "Someone"} in ${where}`)}</p>`, text: r.snippet, ...(author ? { author } : {}), published: r.time,
  };
}

/** A rendered feed with its ETag, or a 304 when the reader already has it. Only its reader may cache it. */
export async function feedResponse(c: C, format: FeedFormat, doc: FeedDoc): Promise<Response> {
  const out = renderFeed(format, doc);
  const etag = `"${(await sha256Hex(out)).slice(0, 32)}"`;
  const headers = { "content-type": FEED_FORMATS[format], etag, "cache-control": "private, max-age=60", "x-content-type-options": "nosniff" };
  if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(out, { status: 200, headers });
}

/** Slack's answers to an incoming webhook: plain text, with its error words. */
const slackError = (e: unknown): Response => {
  const code = e instanceof ApiError ? e.code : "internal";
  const msg = e instanceof Error ? e.message : String(e);
  const word = /^[a-z_]+$/.test(msg) ? msg
    : code === "not_found" ? "no_service"
    : code === "mechanism_off" || code === "forbidden" ? "action_prohibited"
    : code === "topic_paused" ? "channel_is_archived"
    : code === "insufficient_balance" || code === "spend_cap_exceeded" ? "posting_to_channel_denied"
    : code === "rate_limited" ? "rate_limited"
    : code === "invalid_message" || code === "bad_request" || code === "message_too_large" ? "invalid_payload" : "internal_error";
  const status = word === "no_service" || word === "channel_not_found" ? 404 : word === "channel_is_archived" ? 410 : word === "rate_limited" ? 429
    : word === "invalid_payload" || word === "no_text" ? 400 : word === "internal_error" ? 500 : 403;
  return new Response(word === msg || !(e instanceof ApiError) ? word : `${word}: ${msg}`, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
};

export function registerIntegrationRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const meter = (c: C, id: string, p: Awaited<ReturnType<PrincipalFn>>, sku?: PriceSku) => meterApiRequest(c.env, id, p, "chat", sku);
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));
  const feedUrl = (c: C, token: string, f: FeedFormat) => `${c.env.BASE_URL}/v1/chat/${wsParam(c)}/feeds/${token}/${f}`;

  // ---------- feeds ----------
  app.post("/v1/chat/:ws/feeds", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).createFeed(id, b));
    await audit(c.env, id, actorOf(p), "chat.feed.create", { workspace: wsParam(c), feed: r.id, scope: r.scope, channel: r.channel ?? null });
    return c.json({ ...r, urls: { rss: feedUrl(c, r.token, "rss"), atom: feedUrl(c, r.token, "atom"), json: feedUrl(c, r.token, "json") } }, 201);
  });

  app.get("/v1/chat/:ws/feeds", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ feeds: unwrap(await ws(c).listFeeds(id, c.req.query("all") === "1")) });
  });

  app.delete("/v1/chat/:ws/feeds/:id", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).revokeFeed(id, c.req.param("id")));
    await audit(c.env, id, actorOf(p), "chat.feed.revoke", { workspace: wsParam(c), feed: r.id });
    return c.json(r);
  });

  /**
   * A feed, by its token (no other credential: feed readers can't sign in). It reads as the
   * member who made it, like a history page, so it stops working when they can't read the room.
   */
  app.get("/v1/chat/:ws/feeds/:token/:format", async (c) => {
    const token = c.req.param("token");
    const format = c.req.param("format").replace(/\.(xml|json)$/, "");
    if (!/^sfeed_[a-z2-7]{32}$/.test(token) || !isFeedFormat(format)) throw new ApiError("not_found", "no such feed");
    const f = unwrap(await ws(c).resolveFeed(await sha256Hex(token)));
    const base = chatOrigin(c.env);
    let items: FeedItem[];
    if (f.scope === "search") {
      // Read as the member who made it: only what they can still read, newest first.
      const page = await searchWorkspace(c.env, f.account, f.workspace, { q: f.query!, sort: "recent", limit: FEED_ITEMS });
      items = page.results.map((r) => searchItem(r, c.env));
    } else if (f.scope === "inbox") {
      const page = unwrap(await topicStub(c.env, f.topic).poll({ format: "json", since: "all", filter: {}, caller: caller(f.account), poll: true }));
      items = page.filter((e) => e.event === undefined || e.event === "message").slice(-FEED_ITEMS).reverse().map((e) => inboxItem(e, c.env));
    } else {
      const page = unwrap(await roomStub(c.env, f.topic).chatHistory(caller(f.account), { limit: FEED_ITEMS, ...(f.thread ? { thread: f.thread } : {}) }));
      items = page.messages.map((m) => chatItem(m, f, c.env)).filter((i): i is FeedItem => !!i).sort((a, b) => b.published - a.published);
    }
    const room = f.channel ? `c_${f.channel}` : f.dm ? `d_${f.dm}` : null;
    const home = f.scope === "search" ? `${base}/chat/@${f.workspace}?search=${encodeURIComponent(f.query!)}` : !room ? `${base}/chat/` : f.thread ? messageUrl(base, f.workspace, room, f.thread) : roomUrl(base, f.workspace, room);
    return feedResponse(c, format, { title: f.title, description: f.description, home, self: feedUrl(c, token, format), items });
  });

  /**
   * Anonymous public feed for a world-readable (`public_read`) channel: RSS 2.0, Atom 1.0 or JSON Feed
   * at `/v1/chat/:ws/channels/:c/feed/:format` (e.g. `rss`, `atom`, `json`, `rss.xml`, `atom.xml`, `feed.json`).
   * Returns 404 for private, encrypted, or non-world-readable channels.
   */
  app.get("/v1/chat/:ws/channels/:c/feed/:format", async (c) => {
    const channel = c.req.param("c");
    const rawFormat = c.req.param("format").replace(/^feed\./, "").replace(/\.(xml|json)$/, "");
    if (!isFeedFormat(rawFormat)) throw new ApiError("not_found", "feed format is rss, atom or json");
    const pub = unwrap(await ws(c).publicChannel(channel));
    const anonCaller: Caller = { accountId: null, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null };
    const page = unwrap(await roomStub(c.env, pub.topic).chatHistory(anonCaller, { limit: FEED_ITEMS }));
    const f = { workspace: pub.workspace, channel: pub.name };
    const items = page.messages.map((m) => chatItem(m, f, c.env)).filter((i): i is FeedItem => !!i).sort((a, b) => b.published - a.published);
    const home = `${chatOrigin(c.env)}/chat/@${pub.workspace}/${pub.name}`;
    const self = `${c.env.BASE_URL}/v1/chat/${pub.workspace}/channels/${pub.name}/feed/${rawFormat}`;
    const out = renderFeed(rawFormat, {
      title: `#${pub.name} — @${pub.workspace}`,
      description: pub.description || pub.topic_line || `Public feed for #${pub.name} in @${pub.workspace}`,
      home,
      self,
      items,
    });
    const etag = `"${(await sha256Hex(out)).slice(0, 32)}"`;
    const headers = { "content-type": FEED_FORMATS[rawFormat], etag, "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" };
    if (c.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(out, { status: 200, headers });
  });

  // ---------- webhooks ----------
  const hookUrl = (c: C, token: string) => `${c.env.BASE_URL}/v1/chat/${wsParam(c)}/hooks/${token}`;

  app.post("/v1/chat/:ws/webhooks", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).createWebhook(id, b));
    await audit(c.env, id, actorOf(p), "chat.webhook.create", { workspace: wsParam(c), webhook: r.id, direction: r.direction, channel: r.channel, ...(r.url ? { url: r.url } : {}) });
    return c.json({ ...r, ...(r.token ? { url: hookUrl(c, r.token) } : {}) }, 201);
  });

  app.get("/v1/chat/:ws/webhooks", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meter(c, id, p);
    return c.json({ webhooks: unwrap(await ws(c).listWebhooks(id, c.req.query("channel") || null)) });
  });

  app.patch("/v1/chat/:ws/webhooks/:id", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const b = await body(c);
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).updateWebhook(id, c.req.param("id"), b));
    await audit(c.env, id, actorOf(p), "chat.webhook.update", { workspace: wsParam(c), webhook: r.id, fields: Object.keys(b) });
    return c.json({ ...r, ...(r.token ? { url: hookUrl(c, r.token) } : {}) });
  });

  app.delete("/v1/chat/:ws/webhooks/:id", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    await meter(c, id, p, "chat_change");
    const r = unwrap(await ws(c).deleteWebhook(id, c.req.param("id")));
    await audit(c.env, id, actorOf(p), "chat.webhook.delete", { workspace: wsParam(c), webhook: c.req.param("id") });
    return c.json(r);
  });

  /**
   * An incoming webhook: what a Slack incoming webhook takes (JSON, or a form with `payload`),
   * posted to its channel as its bot. Answers like Slack: `ok`, or an error word.
   */
  app.post("/v1/chat/:ws/hooks/:token", async (c) => {
    try {
      const token = c.req.param("token");
      if (!/^shook_[a-z2-7]{32}$/.test(token)) throw new ApiError("not_found", "no_service");
      const raw = await c.req.text();
      if (raw.length > MAX_HOOK_BYTES) throw new ApiError("message_too_large", "invalid_payload");
      let payload: SlackPayload;
      try {
        const type = c.req.header("content-type") ?? "";
        const json = type.includes("x-www-form-urlencoded") ? new URLSearchParams(raw).get("payload") ?? "" : raw;
        payload = JSON.parse(json) as SlackPayload;
      } catch { throw new ApiError("bad_request", "invalid_payload"); }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new ApiError("bad_request", "invalid_payload");
      // SubEtha's own fields win: `message` (Markdown or `content_type`), else Slack's.
      const content = typeof payload.message === "string" && payload.message.trim()
        ? { message: payload.message, content_type: payload.content_type === "text/plain" ? "text/plain" as const : CHAT_MARKDOWN }
        : slackToMarkdown(payload);
      if (!content) throw new ApiError("bad_request", "no_text");
      const thread = typeof payload.thread_ts === "string" && ULID_RE.test(payload.thread_ts) ? payload.thread_ts.toUpperCase() : undefined;
      const hook = unwrap(await ws(c).resolveIncoming(await sha256Hex(token)));
      const envelope = { topic: hook.topic, ...content, chat: thread ? { v: 1, kind: "reply", thread } : { v: 1, kind: "post" } } as Envelope;
      const idem = c.req.header("idempotency-key") ?? null;
      unwrap(await topicStub(c.env, hook.topic).publish({
        envelope, caller: caller(hook.bot.account), autoCreateOwner: null, mustExist: NO_ROOM,
        idempotencyKey: idem ? `hook:${hook.id}:${idem}` : null, bodyHash: idem ? await sha256Hex(raw) : "", dryRun: false, route: ROUTE,
      }));
      return new Response("ok", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    } catch (e) {
      if (!(e instanceof ApiError)) console.error("chat incoming webhook", e);
      return slackError(e);
    }
  });

  // ---------- lookup ----------
  /**
   * Completions for what's being typed: `q` is the token so far (`#gen`, `@al`, `:tad`, `/dep`),
   * or pass `text` and `offset` for a whole draft. Editors and the language server use it.
   */
  app.get("/v1/chat/:ws/complete", async (c) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    const text = c.req.query("text") ?? c.req.query("q") ?? "";
    const offset = c.req.query("offset") === undefined ? text.length : Number(c.req.query("offset"));
    if (!Number.isInteger(offset) || offset < 0 || offset > text.length || text.length > 20_000) throw new ApiError("bad_request", "offset must be a position in text (at most 20000 characters)");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 20) || 20, 1), 100);
    await meter(c, id, p);
    const at = completionAt(text, offset);
    if (!at) return c.json({ kind: null, items: [] });
    const q = at.query.toLowerCase();
    type Item = { label: string; insert: string; detail?: string; description?: string; url?: string };
    let items: Item[] = [];
    const base = chatOrigin(c.env);
    if (at.kind === "mention") {
      const members = unwrap(await ws(c).members(id));
      items = [
        ...members.filter((m) => m.handle.startsWith(q) || (m.name ?? "").toLowerCase().includes(q))
          .map((m) => ({ label: `@${m.handle}`, insert: `@${m.handle}`, detail: [m.name, m.kind !== "human" ? m.kind : null, m.role !== "member" ? m.role : null].filter(Boolean).join(" · ") })),
        ...["here", "channel", "everyone"].filter((k) => k.startsWith(q)).map((k) => ({ label: `@${k}`, insert: `@${k}`, detail: k === "here" ? "Everyone active in this channel" : "Everyone in this channel" })),
      ];
    } else if (at.kind === "channel") {
      if (at.workspace && at.workspace !== wsParam(c)) {
        items = [];
      } else {
        const chans = unwrap(await ws(c).listChannels(id));
        const prefix = at.workspace ? `#@${at.workspace}/` : "#";
        items = chans.filter((ch) => !ch.archived && ch.name.includes(q)).sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
          .map((ch) => ({ label: `${prefix}${ch.name}`, insert: `${prefix}${ch.name}`, detail: `${ch.private ? "private · " : ""}${ch.member_count} member${ch.member_count === 1 ? "" : "s"}`, description: ch.description || ch.topic_line || undefined, url: `${base}/chat/@${wsParam(c)}/${ch.name}` }));
      }
    } else if (at.kind === "emoji") {
      const custom = unwrap(await ws(c).listEmoji(id)).filter((e) => e.name.includes(q)).map((e) => ({ label: `:${e.name}:`, insert: `:${e.name}:`, detail: "custom emoji" }));
      items = [...custom, ...searchSystemEmoji(q, limit).map((e) => ({ label: `${e.emoji} :${e.name}:`, insert: `:${e.name}:`, detail: e.names.slice(1).map((n) => `:${n}:`).join(" ") || undefined }))];
    } else if (at.kind === "command") {
      const cmds = unwrap(await ws(c).listCommands(id, null));
      items = [
        ...SYSTEM_COMMANDS.filter((s) => s.name.startsWith(q)).map((s) => ({ label: `/${s.name}`, insert: `/${s.name} `, detail: s.usage ? `/${s.name} ${s.usage}` : undefined, description: s.description })),
        ...cmds.filter((k) => k.name.startsWith(q)).map((k) => ({ label: `/${k.name}`, insert: `/${k.name} `, detail: k.usage ? `/${k.name} ${k.usage}` : undefined, description: `${k.description}${k.channel ? ` (#${k.channel})` : ""}` })),
      ];
    } else {
      const cmd = at.command!;
      const needsChannels = cmd === "join" || cmd === "leave" || (cmd === "search" && /^in:/i.test(at.query));
      const needsMembers = cmd === "invite" || cmd === "kick" || cmd === "dm" || (cmd === "search" && /^(from|with|mentions):/i.test(at.query));
      const needsCommands = !SYSTEM_COMMAND_NAMES.has(cmd);
      const [channels, members, commands] = await Promise.all([
        needsChannels ? ws(c).listChannels(id).then(unwrap) : Promise.resolve(undefined),
        needsMembers ? ws(c).members(id).then(unwrap) : Promise.resolve(undefined),
        needsCommands ? ws(c).listCommands(id, null).then(unwrap) : Promise.resolve(undefined),
      ]);
      items = completeCommandArgs(at, { channels, members, commands, baseUrl: base, workspace: wsParam(c) })
        .map(({ label, insert, detail, description, url }) => ({ label, insert, detail, description, url }));
    }
    return c.json({ kind: at.kind, query: at.query, start: at.start, end: at.end, items: items.slice(0, limit).map((i) => Object.fromEntries(Object.entries(i).filter(([, v]) => v !== undefined))) });
  });
}
