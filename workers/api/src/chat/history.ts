// History beyond retention, search and export over REST (spec/chat.md §10, CHAT_PLAN.md Phase 8).
// Search asks the WorkspaceDO which rooms the member may search (they can read them and the search
// mechanism applies there), then asks the workspace's SearchDO; the workspace owner pays. Export
// pages through a room's hot and archived messages, oldest first, as JSON pages or one NDJSON stream.
import type { Hono } from "hono";
import { parseSearchQuery, searchIsEmpty, searchPlacesIn } from "@subetha/sdk/chat";
import { callerOf, scopeAllows } from "../auth.ts";
import { requireDbaGrant } from "../dba.ts";
import { MAX_SEARCH_LIMIT, searchStub } from "../durable/search.ts";
import { topicStub } from "../durable/topic.ts";
import { workspaceStub } from "../durable/workspace.ts";
import { messageUrl } from "../durable/workspace-attention.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { Env, Principal } from "../types.ts";
import { requireReader, roomTopic, wsParam, type C, type PrincipalFn, type Vars } from "./routes.ts";

export interface SearchResultView {
  id: string; channel?: string; dm?: string; thread?: string; kind: string; time: number;
  from: { account: string | null; handle?: string }; snippet: string; marks: [number, number][]; permalink: string;
}
export interface SearchPageView { results: SearchResultView[]; has_more: boolean; cursor?: string; sort: "recent" | "relevant"; query: string }

/** Export pages are at most this many messages; the NDJSON stream reads them in turn. */
export const EXPORT_PAGE = 1000;

/**
 * One page of a member's workspace search. `canRead(topic)` narrows rooms further (a token's
 * scopes). Errors in the query are bad_request, with what couldn't be read.
 */
export async function searchWorkspace(env: Env, account: string, ws: string, o: {
  q: string; sort?: "recent" | "relevant"; limit?: number; cursor?: string; canRead?: (topic: string) => boolean;
}): Promise<SearchPageView> {
  const query = parseSearchQuery(o.q);
  if (query.errors.length) throw new ApiError("bad_request", `can't search for that: ${query.errors.join("; ")}`);
  const sort = o.sort ?? "recent";
  if (searchIsEmpty(query)) return { results: [], has_more: false, sort, query: o.q };
  const places = searchPlacesIn(query, ws);
  if (!places) throw new ApiError("bad_request", `this search is in @${ws}: ${[...query.workspaces, ...query.places.map((p) => p.workspace)].filter((w) => w !== ws).map((w) => `in:@${w}`).join(", ")} names another workspace`);
  const kinds = query.is.filter((i): i is "channel" | "dm" => i === "channel" || i === "dm");
  const scope = unwrap(await workspaceStub(env, ws).searchScope(account, { in: "channels" in places ? places.channels : [], from: query.from, with: query.with, kinds }));
  if (query.in.length && scope.off.length) throw new ApiError("mechanism_off", `search is off in ${scope.off.map((n) => `#${n}`).join(", ")}`);
  const rooms = scope.rooms.filter((r) => !o.canRead || o.canRead(`@${ws}/${r.room}`));
  const page = unwrap(await searchStub(env, ws).search({
    rooms: rooms.map((r) => r.room), query: { ...query, from: scope.from }, sort, limit: o.limit ?? 20, ...(o.cursor ? { cursor: o.cursor } : {}), payer: scope.owner,
  }));
  const results = page.results.map((h): SearchResultView => ({
    id: h.id, ...(h.room.startsWith("c_") ? { channel: h.room.slice(2) } : { dm: h.room.slice(2) }), ...(h.thread ? { thread: h.thread } : {}),
    kind: h.kind, time: h.time, from: { account: h.author, ...(h.handle ? { handle: h.handle } : {}) }, snippet: h.snippet, marks: h.marks as [number, number][],
    permalink: messageUrl(env.BASE_URL, ws, h.room, h.id, h.thread),
  }));
  return { results, has_more: page.has_more, ...(page.cursor ? { cursor: page.cursor } : {}), sort, query: o.q };
}

/** What a token may read (a subscribe scope on the room's topic); sessions read everything they're a member of. */
export const tokenCanRead = (p: Principal) => (topic: string) => p.kind !== "token" || scopeAllows(p.scopes, "subscribe", topic);

export function registerHistoryRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/v1/chat/:ws/search", async (c) => {
    const p = await principal(c);
    const ws = wsParam(c);
    const id = requireReader(p, ws);
    await meterApiRequest(c.env, id, p, "chat");
    const q = c.req.query("q") ?? "";
    if (q.length > 1000) throw new ApiError("bad_request", "q is at most 1000 characters");
    const sort = c.req.query("sort") ?? "recent";
    if (sort !== "recent" && sort !== "relevant") throw new ApiError("bad_request", "sort is recent or relevant");
    const limit = c.req.query("limit") === undefined ? 20 : Number(c.req.query("limit"));
    if (!(Number.isInteger(limit) && limit >= 1 && limit <= MAX_SEARCH_LIMIT)) throw new ApiError("bad_request", `limit must be 1–${MAX_SEARCH_LIMIT}`);
    const cursor = c.req.query("cursor") || undefined;
    return c.json(await searchWorkspace(c.env, id, ws, { q, sort, limit, cursor, canRead: tokenCanRead(p) }));
  });

  /**
   * A room's posts, replies and system messages, oldest first, hot and archived: `format=json`
   * for pages ({messages, cursor}), `format=ndjson` (the default) for all of it in one stream.
   */
  const exportRoom = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    const format = c.req.query("format") ?? "ndjson";
    if (format !== "json" && format !== "ndjson") throw new ApiError("bad_request", "format is json or ndjson");
    const cur = c.req.query("cursor");
    if (cur !== undefined && !/^\d{1,15}$/.test(cur)) throw new ApiError("bad_request", "cursor isn't from an export");
    const after = cur ? Number(cur) : 0;
    const stub = topicStub(c.env, topic);
    const caller = callerOf(p);
    if (format === "json") {
      const limit = c.req.query("limit") === undefined ? EXPORT_PAGE : Number(c.req.query("limit"));
      if (!(Number.isInteger(limit) && limit >= 1 && limit <= EXPORT_PAGE)) throw new ApiError("bad_request", `limit must be 1–${EXPORT_PAGE}`);
      const page = unwrap(await stub.chatExport(caller, after, limit));
      return c.json({ messages: page.messages, has_more: page.next !== null, ...(page.next !== null ? { cursor: String(page.next) } : {}) });
    }
    // The first page is read before answering, so access and balance errors are plain errors.
    const first = unwrap(await stub.chatExport(caller, after, EXPORT_PAGE));
    const enc = new TextEncoder();
    const lines = (ms: unknown[]) => enc.encode(ms.map((m) => JSON.stringify(m)).join("\n") + (ms.length ? "\n" : ""));
    let next = first.next;
    const body = new ReadableStream<Uint8Array>({
      start(ctl) { ctl.enqueue(lines(first.messages)); if (next === null) ctl.close(); },
      async pull(ctl) {
        if (next === null) return;
        const r = await stub.chatExport(caller, next, EXPORT_PAGE);
        if (!r.ok) { ctl.enqueue(enc.encode(JSON.stringify({ error: r.error }) + "\n")); ctl.close(); return; }
        ctl.enqueue(lines(r.value.messages));
        next = r.value.next;
        if (next === null) ctl.close();
      },
    });
    const name = topic.slice(topic.indexOf("/") + 1);
    return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${wsParam(c)}-${name}.ndjson"` } });
  };
  /**
   * Everything the member can read in the workspace, as one NDJSON stream: each room's messages in
   * turn, oldest first, each line naming its `channel` or `dm`. Rooms they can't read are skipped.
   */
  app.get("/v1/chat/:ws/export", async (c) => {
    const p = await principal(c);
    const ws = wsParam(c);
    const id = requireReader(p, ws);
    await meterApiRequest(c.env, id, p, "chat");
    const w = workspaceStub(c.env, ws);
    const [channels, dms] = [unwrap(await w.listChannels(id)), unwrap(await w.listDms(id))];
    const canRead = tokenCanRead(p);
    const rooms = [
      ...channels.map((ch) => ({ topic: ch.topic, label: { channel: ch.name } as Record<string, string> })),
      ...dms.map((d) => ({ topic: d.topic, label: { dm: d.id } as Record<string, string> })),
    ].filter((r) => canRead(r.topic));
    const caller = callerOf(p);
    const enc = new TextEncoder();
    let i = 0, next: number | null = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        for (;;) {
          const room = rooms[i];
          if (!room) { ctl.close(); return; }
          const r = await topicStub(c.env, room.topic).chatExport(caller, next ?? 0, EXPORT_PAGE);
          if (!r.ok) {
            // Not readable (not joined, a private channel left since) or unpaid: say so and move on.
            ctl.enqueue(enc.encode(JSON.stringify({ ...room.label, error: r.error.code, message: r.error.message }) + "\n"));
            i++; next = 0;
            continue;
          }
          next = r.value.next;
          if (next === null) { i++; next = 0; }
          if (r.value.messages.length) { ctl.enqueue(enc.encode(r.value.messages.map((m) => JSON.stringify({ ...room.label, ...m })).join("\n") + "\n")); return; }
        }
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "content-disposition": `attachment; filename="${ws}.ndjson"` } });
  });

  app.get("/v1/chat/:ws/channels/:c/export", exportRoom);
  app.get("/v1/chat/:ws/dms/:dm/export", exportRoom);
}
