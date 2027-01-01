// Profiles of a topic (CORE_BOUNDARY_PLAN.md §3.1, src/durable/topic/profile.ts): who reads a topic
// that a profile manages, and what happens when the relay doesn't have the profile (B6).
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ChatAccess } from "../src/chat/types.ts";
import type { ChatTopicDO } from "../src/durable/topic-chat/topic.ts";
import { topicStub } from "../src/durable/topic.ts";
import { configure } from "../src/durable/topic/config.ts";
import { managedBy } from "../src/durable/topic/profile.ts";
import type { TopicPolicy } from "../src/model.ts";
import { requireForwardTarget, requireSubscribableTopic } from "../src/endpoint-model.ts";
import { callerFor } from "../src/relay-profile.ts";
import type { Caller, Env, Principal, PublishInput } from "../src/types.ts";
import { bootstrap, call, type Json } from "./helpers.ts";
import { chatDescribe, hasChat } from "./with-chat.ts";

const E = env as unknown as Env;
const inTopic = <T>(name: string, f: (t: ChatTopicDO) => T | Promise<T>) => runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName(name)), (o) => f(o as unknown as ChatTopicDO));
const who = (accountId: string | null, more: Partial<Caller> = {}): Caller => ({ accountId, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null, ...more });
/** A policy field no profile has. */
const unknown = { mystery: { kind: "room" } } as unknown as TopicPolicy;

describe("who manages a topic", () => {
  it("is its owner, a profile, or nobody when the relay lacks the profile", () => {
    expect(managedBy(undefined)).toBeNull();
    expect(managedBy({ public_read: true, quiet_hours: { start: "22:00", end: "07:00" }, min_priority: { sms: 4 } })).toBeNull();
    // Problem reports lie beside a topic's messages and change nothing about who reads them.
    expect(managedBy({ reports: { keys: [] } })).toBeNull();
    expect(managedBy({ chat: { workspace: "@a", kind: "dm" } })).not.toBeNull();
    expect(managedBy({ ...unknown, public_read: true })!.canRead(null as never, who("a"))).toBe(false);
  });
});

chatDescribe("who reads a chat topic", () => {
  const members = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, { handle: id.replace(/\W/g, ""), role: "member", kind: "human" }])) as ChatAccess["members"];
  const reads = (kind: "channel" | "dm" | "member" | "command", access: Partial<ChatAccess> | null, c: Caller) => inTopic(`@prof/${kind}`, (t) => {
    t.meta = { name: `@prof/${kind}`, owner: "payer", policy: { public_read: true, allowed_readers: ["outsider"], chat: { workspace: "@prof", kind } }, created_at: 0 };
    t.chatAccess = access && { workspace: "prof", room: kind, kind, private: false, archived: false, members: members("ann", "ann:cred", "bot"), ...access } as ChatAccess;
    return t.canRead(c);
  });

  it.each(["channel", "dm", "command"] as const)("%s: members and the paying owner, whatever the topic's own policy says", async (kind) => {
    expect(await reads(kind, {}, who("ann"))).toBe(true);
    expect(await reads(kind, {}, who("payer"))).toBe(true);
    expect(await reads(kind, {}, who("outsider"))).toBe(false);
    expect(await reads(kind, {}, who(null))).toBe(false);
    // An AI client is its own member, not the account that connected it.
    expect(await reads(kind, {}, who("ann", { member: "ann:cred" }))).toBe(true);
    expect(await reads(kind, {}, who("ann", { member: "ann:other" }))).toBe(false);
    expect(await reads(kind, {}, who("payer", { member: "payer:cred" }))).toBe(false);
    // A device linked to a member here reads as that member, and only in this workspace.
    expect(await reads(kind, {}, who("payer", { actsAs: { prof: "bot" } }))).toBe(true);
    expect(await reads(kind, {}, who("outsider", { actsAs: { other: "bot" } }))).toBe(false);
    // Before the workspace has said who is in it.
    expect(await reads(kind, null, who("ann"))).toBe(false);
  });

  it("an inbox: only the member, not the owner who pays", async () => {
    expect(await reads("member", {}, who("ann"))).toBe(true);
    expect(await reads("member", {}, who("payer"))).toBe(false);
    expect(await reads("member", {}, who("outsider"))).toBe(false);
  });

  it("a world-readable channel: anyone, unless it is private or encrypted", async () => {
    expect(await reads("channel", { public_read: true }, who(null))).toBe(true);
    expect(await reads("channel", { public_read: true, private: true }, who(null))).toBe(false);
    expect(await reads("channel", { public_read: true, encrypted: true } as Partial<ChatAccess>, who(null))).toBe(false);
    expect(await reads("dm", { public_read: true }, who(null))).toBe(false);
  });
});

describe("the tables of a profile", () => {
  const tables = (name: string) => inTopic(name, (t) => t.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE 'chat%' OR name LIKE 'report%') ORDER BY name").toArray().map((r) => r.name));
  const key = { kty: "EC", crv: "P-256", x: "axfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpY", y: "T-NC4v4af5uO5-tKfA-eFivOM1drMV7Oy7ZAaDe_UfU" };

  it("are only in the topics it applies to, or did", async () => {
    const owner = await bootstrap("tablesp", 5);
    const name = "@tablesp/plain", read = () => call(owner.token, "GET", `/v1/reports?topic=${name}`);
    expect((await call(owner.token, "POST", `/${name}`, { message: "hi" })).status).toBe(200);
    expect(await tables(name)).toEqual([]);
    await runDurableObjectAlarm(E.TOPIC.get(E.TOPIC.idFromName(name)));
    // Asking a topic that takes no reports for its reports.
    expect((await read()).body).toMatchObject({ reports: [] });
    expect((await call(owner.token, "GET", `/v1/reports/01ARZ3NDEKTSV4RRFFQ69G5FAV?topic=${name}`)).status).toBe(404);

    expect((await call(owner.token, "PUT", `/v1/topics/${name}`, { policy: { reports: { keys: [key] } } })).status).toBe(200);
    expect(await tables(name)).toEqual(["report_sent", "reports"]);
    // Reports outlast the setting, so their tables do too.
    expect((await call(owner.token, "PUT", `/v1/topics/${name}`, { policy: {} })).status).toBe(200);
    expect(await tables(name)).toEqual(["report_sent", "reports"]);
    expect((await read()).status).toBe(200);
    expect((await call(owner.token, "DELETE", `/v1/topics/${name}`)).status).toBe(200);

    if (!hasChat) return;
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    expect(await tables("@tablesp/c_general")).toEqual(["chat_archive", "chat_archive_segments", "chat_messages", "chat_pins", "chat_reactions", "chat_search_outbox", "chat_versions"]);
  });
});

describe("a topic whose profile the relay doesn't have", () => {
  it("refuses publishing, reading and changes, also from its owner, and can be deleted", async () => {
    const owner = await bootstrap("closedp", 5);
    const name = "@closedp/room";
    expect((await call(owner.token, "PUT", `/v1/topics/${name}`, { policy: { public_read: true, public_publish: true } })).status).toBe(201);
    expect((await call(owner.token, "POST", `/${name}`, { message: "before" })).status).toBe(200);
    const open = (await topicStub(E, name).getMeta())!;
    await inTopic(name, (t) => { t.meta = { ...open, policy: { ...open.policy, ...unknown } }; t.kv.put("meta", t.meta); });

    for (const token of [owner.token, null]) {
      const sent = await call(token, "POST", `/${name}`, { message: "hi" });
      expect([sent.status, sent.body.error]).toEqual([403, "forbidden"]);
      expect((await call(token, "GET", `/${name}/json?poll=1`)).status).toBe(403);
    }
    expect(await inTopic(name, (t) => configure(t, { ...open, policy: {} }).then(() => "changed", (e: Error) => e.message))).toContain("forbidden");
    expect((await topicStub(E, name).getMeta())!.policy).toMatchObject(unknown);

    // Nor through the routes, or by sending other topics' messages to it.
    expect((await call(owner.token, "PUT", `/v1/topics/${name}`, { policy: {} })).status).toBe(409);
    expect((await call(owner.token, "PUT", "/v1/topics/@closedp/other", { policy: { dead_letter: name } })).status).toBe(400);
    await expect(requireForwardTarget(E, open.owner, name)).rejects.toMatchObject({ code: "bad_request" });
    await expect(requireSubscribableTopic(E, open.owner, name)).rejects.toMatchObject({ code: "forbidden" });

    expect((await call(owner.token, "DELETE", `/v1/topics/${name}`)).status).toBe(200);
    expect(await inTopic(name, (t) => t.sql.exec("SELECT 1 FROM messages").toArray().length)).toBe(0);
  });
});

chatDescribe("who a caller is on a topic", () => {
  const device: Principal = { kind: "device", accountId: "payer", deviceId: "dev_x", transports: null, denyTransports: null };
  /** An environment that counts the questions asked of D1. */
  const counted = () => {
    const asked: string[] = [];
    const DB = new Proxy(E.DB, { get: (db, k) => k === "prepare" ? (q: string) => { asked.push(q); return db.prepare(q); } : Reflect.get(db, k) });
    return { asked, env: { ...E, DB } as typeof E };
  };

  it("is looked up only for devices, and only on names a profile gives out", async () => {
    await E.DB.prepare("INSERT INTO chat_members (workspace, account_id, handle, role, joined_at) VALUES ('whoisp', 'payer:dev:dev_x', 'helper', 'bot', 1)").run();
    const { asked, env } = counted();
    for (const topic of ["plain", "@whoisp/plain", "@whoisp/alerts_db"]) expect((await callerFor(env, device, topic)).actsAs).toBeUndefined();
    const token: Principal = { kind: "token", accountId: "payer", tokenId: "t", scopes: ["admin"], caps: { daily: null, total: null }, transports: null };
    expect((await callerFor(env, token, "@whoisp/c_general")).actsAs).toBeUndefined();
    expect(asked).toEqual([]);

    // Among several topics, one that needs it is enough.
    expect(await callerFor(env, device, "plain", "@whoisp/c_general")).toMatchObject({ accountId: "payer", actsAs: { whoisp: "payer:dev:dev_x" } });
    expect(asked).toHaveLength(1);
    // Somebody already known isn't looked up again.
    expect((await callerFor(env, { ...device, actsAs: { whoisp: "bot" } }, "@whoisp/c_general")).actsAs).toEqual({ whoisp: "bot" });
    expect(asked).toHaveLength(1);
  });
});

chatDescribe("publishing to a managed topic", () => {
  const workspace = async (ws: string) => {
    const owner = await bootstrap(ws, 5);
    expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
    return owner;
  };

  it("takes nothing in a request for the relay's own word", async () => {
    const owner = await workspace("relayw");
    const relay = { as: "system" }, input = { relay, mustExist: "x", envelope: { relay } };
    const message = { message: "from the relay", chat: { v: 1, kind: "system" }, ...input };
    for (const [path, body] of [
      ["/", { ...message, topic: "@relayw/c_general" }], ["/@relayw/c_general", message], ["/@relayw/c_general?relay=system", message],
      ["/v1/chat/relayw/channels/general/messages", message],
    ] as const) {
      const r = await call(owner.token, "POST", path, body);
      if (r.status === 200) expect((r.body.message?.from ?? r.body.from) as Json).toMatchObject({ kind: "human" });
      else expect(r.status).toBeGreaterThanOrEqual(400);
    }
    const stored = await inTopic("@relayw/c_general", (t) => t.sql.exec<{ json: string }>("SELECT json FROM messages").toArray().map((r) => JSON.parse(r.json) as Json));
    expect(stored.filter((m) => m.from?.kind === "gateway" && m.message === "from the relay")).toEqual([]);
  });

  it("counts every one of several publishes made at once", async () => {
    const owner = await workspace("atonce");
    const root = await call(owner.token, "POST", "/v1/chat/atonce/channels/general/messages", { message: "root" });
    const id = String(root.body.id ?? root.body.message?.id);
    const at = Math.floor(Date.now() / 1000);
    const input = (n: number): PublishInput => ({
      envelope: { topic: "@atonce/c_general", message: `reply ${n}`, time: at, chat: { v: 1, kind: "reply", thread: id } },
      caller: who(owner.account_id), autoCreateOwner: null, idempotencyKey: null, bodyHash: "", dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
    });
    const sent = await Promise.all(Array.from({ length: 6 }, (_, n) => topicStub(E, "@atonce/c_general").publish(input(n))));
    expect(sent.map((r) => r.ok)).toEqual(Array(6).fill(true));
    expect(await inTopic("@atonce/c_general", (t) => t.sql.exec("SELECT reply_count FROM chat_messages WHERE id = ?", id.toUpperCase()).one())).toEqual({ reply_count: 6 });
  });

  it("applies one member's rate limit across publishes made at once", async () => {
    const owner = await workspace("atlimit");
    await inTopic("@atlimit/c_general", (t) => { const a = t.chatAccess!; t.chatAccess = { ...a, members: { ...a.members, [owner.account_id]: { ...a.members[owner.account_id]!, rate_per_min: 1, burst: 3 } } }; });
    const sent = await Promise.all(Array.from({ length: 6 }, (_, n) => topicStub(E, "@atlimit/c_general").publish({
      envelope: { topic: "@atlimit/c_general", message: `n ${n}` }, caller: who(owner.account_id), autoCreateOwner: null, idempotencyKey: null, bodyHash: "", dryRun: false, route: { mode: "any", maxCost: null, deny: [], allow: null },
    })));
    expect(sent.filter((r) => r.ok)).toHaveLength(3);
    expect(sent.flatMap((r) => (r.ok ? [] : [r.error.code]))).toEqual(Array(3).fill("rate_limited"));
  });
});
