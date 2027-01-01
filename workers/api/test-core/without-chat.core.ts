// What is left of chat on a relay whose profiles don't include it (CORE_BOUNDARY_PLAN.md §4).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { runCron } from "../src/cron.ts";
import { topicStub } from "../src/durable/topic.ts";
import type { TopicDO } from "../src/durable/topic.ts";
import type { Env } from "../src/types.ts";
import { toolCatalog } from "../src/mcp-tools.ts";
import { auth, BASE, bootstrap, call } from "../test/helpers.ts";

const E = env as unknown as Env;
const inTopic = <T>(name: string, f: (t: TopicDO) => T | Promise<T>) => runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName(name)), (o) => f(o as unknown as TopicDO));

it("has none of chat's routes, tools or tables", async () => {
  const owner = await bootstrap("plainrelay", 5);
  for (const [method, path] of [["POST", "/v1/chat/workspaces"], ["GET", "/v1/chat/me"], ["GET", "/v1/chat/plainrelay/channels"]] as const) {
    expect((await call(owner.token, method, path, method === "POST" ? {} : undefined)).status, path).toBe(404);
  }
  expect(toolCatalog().tools.filter((t) => /^chat_|SubEtha Chat/.test(JSON.stringify([t.name, t.description]))).map((t) => t.name)).toEqual([]);
  expect((await call(owner.token, "POST", "/@plainrelay/news", { message: "hi" })).status).toBe(200);
  const tables = await inTopic("@plainrelay/news", (t) => t.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'chat%'").toArray());
  expect(tables).toEqual([]);
});

it("gives out the names a workspace would have taken", async () => {
  const owner = await bootstrap("plainnames", 5);
  await E.DB.prepare("INSERT INTO chat_workspaces (handle, owner_account_id, created_at) VALUES ('plainnames', ?, 0)").bind(owner.account_id).run();
  expect((await call(owner.token, "POST", "/@plainnames/c_general", { message: "an ordinary topic" })).status).toBe(200);
});

it("refuses everyone a room stored when it had chat, also the owner and a member", async () => {
  const owner = await bootstrap("oldrooms", 5), member = await bootstrap("oldmember", 5), name = "@oldrooms/c_general";
  expect((await call(owner.token, "PUT", `/v1/topics/${name}`, { policy: { public_read: true, public_publish: true } })).status).toBe(201);
  expect((await call(owner.token, "POST", `/${name}`, { message: "before" })).status).toBe(200);
  const meta = (await topicStub(E, name).getMeta())!, policy = { ...meta.policy, allowed_readers: [member.account_id], chat: { workspace: "@oldrooms", kind: "channel" as const } };
  await E.DB.prepare("UPDATE topics SET policy = ? WHERE name = ?").bind(JSON.stringify(policy), name).run();
  await inTopic(name, (t) => {
    t.meta = { ...meta, policy };
    t.kv.put("meta", t.meta);
    // What chat stored beside it: who is in the room.
    t.kv.put("chat_access", { workspace: "oldrooms", room: "general", kind: "channel", private: false, archived: false, public_read: true, members: { [member.account_id]: { handle: "m", role: "member", kind: "human" } } });
  });

  for (const token of [owner.token, member.token, null]) {
    expect((await call(token, "POST", `/${name}`, { message: "hi" })).status).toBe(403);
    expect((await call(token, "GET", `/${name}/json?poll=1`)).status).toBe(403);
  }
  const ws = await SELF.fetch(`${BASE}/${name}/ws`, { headers: auth(member.token, { upgrade: "websocket" }) });
  expect(ws.status).toBe(403);
  // The owner's export says the room is there, without what was written in it.
  const exported = await call(owner.token, "GET", "/v1/export");
  expect(exported.status).toBe(200);
  expect(exported.body.topics.map((t: { name: string }) => t.name)).toContain(name);
  expect(exported.body.retained_messages[name]).toBeUndefined();
  expect(exported.body.chat_workspaces).toBeUndefined();
});

it("does its nightly work", async () => {
  const owner = await bootstrap("dailyplain", 5);
  await runCron("17 3 * * *", E, Date.now());
  expect((await call(owner.token, "POST", "/@dailyplain/x", { message: "still here" })).status).toBe(200);
});
