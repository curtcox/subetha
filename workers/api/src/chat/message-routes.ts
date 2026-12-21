// Chat REST routes for messages in channels and DMs: history, posts, edits, deletes, reactions and pins.
import type { Hono } from "hono";
import { CHAT_MARKDOWN, isReaction } from "@subetha/sdk/chat";
import { ULID_RE, validateEnvelope, type Envelope } from "@subetha/sdk/protocol";
import { callerOf, linkedMember, requireAccount, scopeAllows } from "../auth.ts";
import { requireDbaGrant } from "../dba.ts";
import { topicStub, workspaceStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import type { Principal } from "../types.ts";
import { resolveUploads } from "./media.ts";
import { wsParam, body, requireReader, roomTopic, messageId, ROUTE, type ChatRouteKit } from "./route-helpers.ts";
import type { C, Vars } from "../http.ts";

export function registerMessageRoutes(app: Hono<Vars>, kit: ChatRouteKit) {
  const { principal, meter, publishEvent } = kit;
  // ---------- messages (channels and DMs) ----------
  const history = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    const q = (k: string) => c.req.query(k) || undefined;
    for (const k of ["before", "after", "thread"]) if (q(k) && !ULID_RE.test(q(k)!)) throw new ApiError("bad_request", `${k} must be a message id`);
    if (q("before") && q("after")) throw new ApiError("bad_request", "pass before or after, not both");
    const limit = q("limit") === undefined ? undefined : Number(q("limit"));
    if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= 100)) throw new ApiError("bad_request", "limit must be 1–100");
    return c.json(unwrap(await topicStub(c.env, topic).chatHistory(callerOf(p), { before: q("before"), after: q("after"), thread: q("thread"), limit })));
  };
  const getMessage = async (c: C) => {
    const p = await principal(c);
    const topic = roomTopic(c, wsParam(c));
    if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
    requireDbaGrant(p, "subscribe", topic);
    return c.json(unwrap(await topicStub(c.env, topic).chatMessage(callerOf(p), messageId(c))));
  };
  /**
   * An envelope the client built itself (spec/chat.md §5: encrypted, and so carrying its own id
   * and time; or signed), published as it is. `check` says what this route may carry.
   */
  const prebuilt = (c: C, topic: string, e: unknown, check: (chat: Record<string, unknown>) => string | null) => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) throw new ApiError("bad_request", "envelope must be a JSON object");
    const env = e as Envelope;
    if (env.topic !== topic) throw new ApiError("bad_request", `envelope.topic must be ${topic}`);
    const chat = env.chat as Record<string, unknown> | undefined;
    const problem = chat ? check(chat) : "envelope needs a chat header";
    if (problem) throw new ApiError("bad_request", problem);
    return publishEvent(c, env);
  };
  const post = async (c: C) => {
    const p = await principal(c);
    const workspace = wsParam(c);
    const topic = roomTopic(c, workspace);
    const b = await body(c);
    if (b.envelope !== undefined) {
      return prebuilt(c, topic, b.envelope, (h) => (h.kind === "post" || h.kind === "reply" ? null : "envelope.chat.kind must be post or reply here (edits go to PATCH …/messages/{id})"));
    }
    if (b.send_at !== undefined || b.delay_s !== undefined) return await schedule(c, p, workspace, topic, b);
    const thread = b.thread === undefined || b.thread === null ? undefined : String(b.thread).toUpperCase();
    // Attachments naming the poster's uploads become the stored files (chat/media.ts).
    const up = p.kind === "anonymous" ? { attachments: b.attachments as Envelope["attachments"], ids: [], bytes: 0 } : await resolveUploads(c.env, workspace, requireAccount(p), b.attachments);
    const attachments = b.attachments !== undefined ? up.attachments : undefined;
    // ntfy clients read `attachment`: the first one (spec/schema message.schema.json).
    const first = b.attachment ?? (Array.isArray(attachments) && attachments.length ? attachments[0] : undefined);
    return publishEvent(c, {
      topic,
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      ...(first !== undefined ? { attachment: first as Envelope["attachment"] } : {}),
      ...(b.priority !== undefined ? { priority: b.priority as Envelope["priority"] } : {}),
      ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}),
      chat: { ...(thread ? { v: 1, kind: "reply", thread, ...(b.broadcast ? { broadcast: true } : {}) } : { v: 1, kind: "post" }), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    }, { ids: up.ids, bytes: up.bytes });
  };
  /**
   * A post held for later (spec/chat.md §8.5): text only, checked now by a dry run, charged
   * scheduled_publish, then published as the caller by the workspace at `send_at`.
   */
  const schedule = async (c: C, p: Principal, workspace: string, topic: string, b: Record<string, unknown>) => {
    const id = requireReader(p, workspace);
    if (p.kind === "token" && !scopeAllows(p.scopes, "publish", topic)) throw new ApiError("forbidden", "token lacks publish scope for this topic");
    requireDbaGrant(p, "publish", topic);
    // A scheduled post fires later as the member and is charged to the member's account; through
    // a link that would move the bill from the connection's sponsor to the member.
    if (linkedMember(p, workspace)) throw new ApiError("forbidden", "scheduled posts aren't available through a linked AI client: post now, or schedule from the member's own session", { code: "linked_schedule" });
    if (b.attachments !== undefined || b.attachment !== undefined) throw new ApiError("bad_request", "scheduled messages are text only (no attachments)");
    if (b.send_at !== undefined && b.delay_s !== undefined) throw new ApiError("bad_request", "pass send_at or delay_s, not both");
    const thread = b.thread === undefined || b.thread === null ? undefined : String(b.thread).toUpperCase();
    const envelope: Envelope = {
      topic,
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.priority !== undefined ? { priority: b.priority as Envelope["priority"] } : {}),
      ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}),
      chat: { ...(thread ? { v: 1, kind: "reply", thread, ...(b.broadcast ? { broadcast: true } : {}) } : { v: 1, kind: "post" }), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    };
    const problems = validateEnvelope(envelope);
    if (problems.length) throw new ApiError("invalid_message", problems.join("; "));
    // The dry run checks membership, the room and the event as a real publish would.
    unwrap(await topicStub(c.env, topic).publish({ envelope, caller: callerOf(p), autoCreateOwner: null, chatWorkspace: true, scheduled: true, idempotencyKey: null, bodyHash: "", dryRun: true, route: ROUTE }));
    if (c.req.query("dry_run") === "1") return c.json({ dry_run: true, operation: "schedule" });
    await meter(c, id, p, "scheduled_publish");
    const view = unwrap(await workspaceStub(c.env, workspace).schedulePost(id, { room: topic.slice(topic.indexOf("/") + 1), ...(b.send_at !== undefined ? { at: b.send_at } : { in_s: b.delay_s }), envelope }));
    return c.json(view, 202);
  };
  const edit = async (c: C) => {
    const b = await body(c);
    if (b.envelope !== undefined) {
      const id = messageId(c);
      return prebuilt(c, roomTopic(c, wsParam(c)), b.envelope, (h) => (h.kind === "edit" && typeof h.target === "string" && h.target.toUpperCase() === id ? null : `envelope.chat must be an edit of ${id}`));
    }
    return publishEvent(c, {
      topic: roomTopic(c, wsParam(c)),
      content_type: (b.content_type as Envelope["content_type"]) ?? CHAT_MARKDOWN,
      ...(b.message !== undefined ? { message: b.message as string } : {}),
      ...(b.title !== undefined ? { title: b.title as string } : {}),
      ...(b.attachments !== undefined ? { attachments: b.attachments as Envelope["attachments"] } : {}),
      chat: { v: 1, kind: "edit", target: messageId(c), ...(b.deny !== undefined ? { deny: b.deny as string[] } : {}) },
    });
  };
  const target = (kind: "delete" | "pin" | "unpin") => async (c: C) =>
    publishEvent(c, { topic: roomTopic(c, wsParam(c)), chat: { v: 1, kind, target: messageId(c) } });
  const reaction = (kind: "react" | "unreact") => async (c: C) => {
    const emoji = c.req.param("emoji")!;
    if (!isReaction(emoji)) throw new ApiError("bad_request", "a reaction is one emoji: :shortcode: or a Unicode emoji");
    return publishEvent(c, { topic: roomTopic(c, wsParam(c)), message: emoji, chat: { v: 1, kind, target: messageId(c) } });
  };

  app.get("/v1/chat/:ws/channels/:c/messages", history);
  app.get("/v1/chat/:ws/dms/:dm/messages", history);
  app.post("/v1/chat/:ws/channels/:c/messages", post);
  app.post("/v1/chat/:ws/dms/:dm/messages", post);
  app.get("/v1/chat/:ws/channels/:c/messages/:id", getMessage);
  app.get("/v1/chat/:ws/dms/:dm/messages/:id", getMessage);
  app.patch("/v1/chat/:ws/channels/:c/messages/:id", edit);
  app.patch("/v1/chat/:ws/dms/:dm/messages/:id", edit);
  app.delete("/v1/chat/:ws/channels/:c/messages/:id", target("delete"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id", target("delete"));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/reactions/:emoji", reaction("react"));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/reactions/:emoji", reaction("react"));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/reactions/:emoji", reaction("unreact"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/reactions/:emoji", reaction("unreact"));
  app.put("/v1/chat/:ws/channels/:c/messages/:id/pin", target("pin"));
  app.put("/v1/chat/:ws/dms/:dm/messages/:id/pin", target("pin"));
  app.delete("/v1/chat/:ws/channels/:c/messages/:id/pin", target("unpin"));
  app.delete("/v1/chat/:ws/dms/:dm/messages/:id/pin", target("unpin"));
}
