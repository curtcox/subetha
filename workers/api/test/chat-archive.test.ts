// SubEtha Chat history archive (spec/chat.md §10.1, CHAT_PLAN.md §5.7, Phase 8): messages past the
// room's retention move to R2 NDJSON segments, and history, threads, permalinks and export read both
// stores as one. Archived messages can be deleted (and are purged from R2) but not edited.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { Env } from "../src/types.ts";
import { FILE_FOREVER } from "../src/durable/topic-archive.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const OPERATOR = { "x-operator-token": "operator-test", "content-type": "application/json" };
const YEAR = 400 * 86400;

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}
const operator = (mechanisms: Record<string, string | null>) => SELF.fetch(`${BASE}/v1/chat/operator/policy`, { method: "PUT", headers: OPERATOR, body: JSON.stringify({ mechanisms }) });
const topic = (name: string) => E.TOPIC.get(E.TOPIC.idFromName(name)) as unknown as { chatHousekeepingAt(now: number): Promise<void> };
/** Runs the room's alarm work as if it were a year from now, so everything is past retention. */
const later = (ws: string, room = "c_general") => topic(`@${ws}/${room}`).chatHousekeepingAt(Math.floor(Date.now() / 1000) + YEAR);
const post = (token: string, ws: string, body: Json) => call(token, "POST", `/v1/chat/${ws}/channels/general/messages`, body);
const history = async (token: string, ws: string, q = "") => (await call(token, "GET", `/v1/chat/${ws}/channels/general/messages${q}`)).body as { messages: Json[]; has_more: boolean };

afterEach(async () => {
  await E.DB.prepare("DELETE FROM chat_operator_policy").run();
});

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  return { owner, bob };
}

async function segments(ws: string): Promise<string[]> {
  const list = await E.FILES!.list({ prefix: `chat-archive/${encodeURIComponent(`@${ws}/c_general`)}/` });
  return Promise.all(list.objects.map(async (o) => new TextDecoder().decode(await (await E.FILES!.get(o.key))!.arrayBuffer())));
}

describe("history archive", () => {
  it("moves messages past retention to R2, and reads them back with the hot ones", async () => {
    const { owner, bob } = await workspace("arch1");
    const root = (await post(bob.token, "arch1", { message: "Deployed **v1** :rocket:" })).body;
    await post(owner.token, "arch1", { message: "nice", thread: root.id });
    await call(owner.token, "PUT", `/v1/chat/arch1/channels/general/messages/${root.id}/reactions/${encodeURIComponent(":tada:")}`);
    await call(owner.token, "PUT", `/v1/chat/arch1/channels/general/messages/${root.id}/pin`);
    const other = (await post(bob.token, "arch1", { message: "second post" })).body;
    const before = await history(bob.token, "arch1");

    await later("arch1");

    // R2 holds the views; the projection holds none of them.
    const segs = await segments("arch1");
    expect(segs.length).toBeGreaterThan(0);
    expect(segs.join("")).toContain("Deployed **v1**");
    const after = await history(bob.token, "arch1");
    expect(after.messages.map((m) => m.id)).toEqual(before.messages.map((m) => m.id));
    const r = after.messages.find((m) => m.id === root.id)!;
    expect(r).toMatchObject({ archived: true, message: "Deployed **v1** :rocket:", reply_count: 1, pinned_by: owner.account_id });
    expect(r.reactions).toEqual([{ emoji: ":tada:", count: 1, accounts: [owner.account_id] }]);
    const { archived: _a, ...rest } = r;
    const { archived: _b, ...was } = before.messages.find((m) => m.id === root.id)!;
    expect(rest).toEqual(was);

    // Permalinks and threads read the archive too.
    expect((await call(bob.token, "GET", `/v1/chat/arch1/channels/general/messages/${other.id}`)).body).toMatchObject({ id: other.id, archived: true, message: "second post" });
    const thread = await history(bob.token, "arch1", `?thread=${root.id}`);
    expect(thread.messages.map((m) => m.message)).toEqual(["Deployed **v1** :rocket:", "nice"]);

    // The thread still takes replies, which stay hot and count on the archived root.
    expect((await post(bob.token, "arch1", { message: "still here", thread: root.id })).status).toBe(200);
    const t2 = await history(bob.token, "arch1", `?thread=${root.id}`);
    expect(t2.messages.map((m) => [m.message, !!m.archived])).toEqual([["Deployed **v1** :rocket:", true], ["nice", true], ["still here", false]]);
    expect((await history(bob.token, "arch1")).messages.find((m) => m.id === root.id)!.reply_count).toBe(2);

    // Edits, reactions and pins are refused; it's history now.
    for (const [m, path, body] of [
      ["PATCH", `/v1/chat/arch1/channels/general/messages/${root.id}`, { message: "rewrite" }],
      ["PUT", `/v1/chat/arch1/channels/general/messages/${root.id}/reactions/${encodeURIComponent("👍")}`, undefined],
      ["DELETE", `/v1/chat/arch1/channels/general/messages/${root.id}/pin`, undefined],
    ] as const) {
      const res = await call(bob.token, m, path, body);
      expect(res.status, `${m} ${path}`).toBe(409);
      expect(res.body.message).toContain("archive");
    }
  });

  it("pages across hot and archived messages in order", async () => {
    const { bob } = await workspace("arch2");
    for (let i = 0; i < 5; i++) await post(bob.token, "arch2", { message: `old ${i}` });
    await later("arch2");
    for (let i = 0; i < 5; i++) await post(bob.token, "arch2", { message: `new ${i}` });
    const all: string[] = [];
    let page = await history(bob.token, "arch2", "?limit=3");
    all.unshift(...page.messages.map((m) => m.message));
    while (page.has_more) {
      page = await history(bob.token, "arch2", `?limit=3&before=${page.messages[0]!.id}`);
      all.unshift(...page.messages.map((m) => m.message));
    }
    // The workspace's join notices are system messages in #general; keep the posts.
    expect(all.filter((m) => /^(old|new) /.test(m))).toEqual([...[0, 1, 2, 3, 4].map((i) => `old ${i}`), ...[0, 1, 2, 3, 4].map((i) => `new ${i}`)]);
    // Going forward from the first archived post crosses into the hot ones.
    const start = (await history(bob.token, "arch2", "?limit=100")).messages.find((m) => m.message === "old 0")!;
    const fwd = await history(bob.token, "arch2", `?after=${start.id}&limit=6`);
    expect(fwd.messages.map((m) => m.message)).toEqual(["old 1", "old 2", "old 3", "old 4", "new 0", "new 1"]);
    expect(fwd.has_more).toBe(true);
  });

  it("deletes archived messages: a tombstone at once, and the text purged from R2", async () => {
    const { owner, bob } = await workspace("arch3");
    const p = (await post(bob.token, "arch3", { message: "the secret plan" })).body;
    await post(bob.token, "arch3", { message: "harmless" });
    await later("arch3");
    expect((await segments("arch3")).join("")).toContain("the secret plan");

    expect((await call(bob.token, "DELETE", `/v1/chat/arch3/channels/general/messages/${p.id}`)).status).toBe(200);
    const m = (await history(bob.token, "arch3")).messages.find((x) => x.id === p.id)!;
    expect(m).toMatchObject({ archived: true, deleted_by: expect.any(String) });
    expect(m.message).toBeUndefined();
    expect(typeof m.deleted_at).toBe("number");

    await later("arch3");
    const after = (await segments("arch3")).join("");
    expect(after).not.toContain("the secret plan");
    expect(after).toContain("harmless");
    // Deleting it again is a no-op error like any deleted message.
    expect((await call(bob.token, "DELETE", `/v1/chat/arch3/channels/general/messages/${p.id}`)).status).toBe(409);
  });

  it("keeps attachments of archived messages", async () => {
    const { bob } = await workspace("arch4");
    const up = await SELF.fetch(`${BASE}/v1/chat/arch4/uploads?name=notes.txt`, { method: "POST", headers: auth(bob.token, { "content-type": "text/plain" }), body: "hello" });
    const file = (await up.json()) as Json;
    expect(up.status).toBe(201);
    const p = (await post(bob.token, "arch4", { message: "see file", attachments: [{ name: "notes.txt", url: file.url }] })).body;
    await later("arch4");
    const row = await E.DB.prepare("SELECT expires FROM files WHERE upper(message_id) = ?").bind(String(p.id).toUpperCase()).first<{ expires: number }>();
    expect(row?.expires).toBe(FILE_FOREVER);
    const m = (await call(bob.token, "GET", `/v1/chat/arch4/channels/general/messages/${p.id}`)).body;
    expect(m).toMatchObject({ archived: true, attachments: [expect.objectContaining({ name: "notes.txt" })] });
  });

  it("drops messages at retention where history_archive is off (or a message denies it)", async () => {
    const { bob } = await workspace("arch5");
    await post(bob.token, "arch5", { message: "archive me" });
    await post(bob.token, "arch5", { message: "forget me", deny: ["history_archive"] });
    await later("arch5");
    let msgs = (await history(bob.token, "arch5")).messages.map((m) => m.message);
    expect(msgs).toContain("archive me");
    expect(msgs).not.toContain("forget me");

    expect((await operator({ history_archive: "forbid" })).status).toBe(200);
    await post(bob.token, "arch5", { message: "gone at retention" });
    await later("arch5");
    msgs = (await history(bob.token, "arch5")).messages.map((m) => m.message);
    expect(msgs).toContain("archive me"); // already archived stays
    expect(msgs).not.toContain("gone at retention");
    expect((await segments("arch5")).join("")).not.toContain("forget me");
  });

  it("refuses archive reads while its rent is unpaid, and archives nothing more", async () => {
    const { bob } = await workspace("arch6");
    const p = (await post(bob.token, "arch6", { message: "archived" })).body;
    await later("arch6");
    await runInTopic("@arch6/c_general", (sql) => sql.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('archive_unpaid', 'true')"));
    const page = await call(bob.token, "GET", "/v1/chat/arch6/channels/general/messages");
    expect(page.status).toBe(402);
    expect(page.body.error).toBe("insufficient_balance");
    expect((await call(bob.token, "GET", `/v1/chat/arch6/channels/general/messages/${p.id}`)).status).toBe(402);
    // New messages stay hot (and readable when the page doesn't reach the archive).
    const hot = (await post(bob.token, "arch6", { message: "hot" })).body;
    expect((await call(bob.token, "GET", `/v1/chat/arch6/channels/general/messages/${hot.id}`)).body.message).toBe("hot");
  });
});

async function runInTopic(name: string, fn: (sql: SqlStorage) => void) {
  await runInDurableObject(E.TOPIC.get(E.TOPIC.idFromName(name)), async (_o, state) => { fn(state.storage.sql); });
}
