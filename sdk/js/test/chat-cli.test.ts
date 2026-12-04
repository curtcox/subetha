// `subetha chat` and ChatClient: the REST calls they make and what they print.
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, type Config } from "../src/cli.ts";
import { formatMessage, parseRoom } from "../src/chat-cli.ts";
import { ChatClient } from "../src/chat/index.ts";

afterEach(() => vi.unstubAllGlobals());

function io() {
  const out: string[] = [], err: string[] = [];
  const cfg: Config = {};
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { SUBETHA_TOKEN: "se_x", SUBETHA_URL: "https://x.test" }, readConfig: async () => cfg, writeConfig: async () => {} } };
}

/** Records requests and answers each with the next canned body. */
function server(...bodies: unknown[]) {
  const calls: { method: string; url: string; body: unknown; headers: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url, body: init.body ? JSON.parse(init.body as string) : undefined, headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 });
  }));
  return calls;
}

const MSG = { id: "01JD5Z8W3V6X0M3K9Q2T4R7B1C", topic: "@acme/c_general", time: 1733313780, kind: "post", from: { handle: "bob", kind: "human" }, message: "Deployed :rocket:", reply_count: 2, edited_at: 1733313800, reactions: [{ emoji: ":tada:", count: 1, accounts: ["acct_x"] }] };

describe("subetha chat", () => {
  it("parses rooms", () => {
    expect(parseRoom("acme/general")).toEqual({ ws: "acme", room: { channel: "general" }, topic: "@acme/c_general" });
    expect(parseRoom("@acme/#ops-alerts")).toEqual({ ws: "acme", room: { channel: "ops-alerts" }, topic: "@acme/c_ops-alerts" });
    expect(parseRoom("acme/dm:abcdefghijklmnopqrstuvwxyz")).toMatchObject({ room: { dm: "abcdefghijklmnopqrstuvwxyz" }, topic: "@acme/d_abcdefghijklmnopqrstuvwxyz" });
    expect(() => parseRoom("general")).toThrow(/acme\/general/);
  });

  it("posts and replies through /v1/chat", async () => {
    const calls = server({ id: "01JD0000000000000000000001" }, { id: "01JD0000000000000000000002" });
    const t = io();
    expect(await main(["chat", "post", "acme/general", "hello", "*all*"], t.io, async () => "")).toBe(0);
    expect(await main(["chat", "reply", "acme/general", "01JD0000000000000000000001", "ok", "--plain"], t.io, async () => "")).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["POST https://x.test/v1/chat/acme/channels/general/messages", "POST https://x.test/v1/chat/acme/channels/general/messages"]);
    expect(calls[0]!.body).toEqual({ message: "hello *all*", content_type: "text/x-subetha-markdown" });
    expect(calls[1]!.body).toEqual({ message: "ok", content_type: "text/plain", thread: "01JD0000000000000000000001" });
    expect(t.out).toEqual(["posted 01JD0000000000000000000001", "posted 01JD0000000000000000000002"]);
  });

  it("creates, invites, joins and lists", async () => {
    const calls = server(
      { workspace: { workspace: "acme" }, general: { name: "general" } },
      { code: "inv_abc" },
      { handle: "bob", role: "member" },
      { channels: [{ name: "general", private: false, archived: false, member_count: 2, topic_line: "hi" }, { name: "secret", private: true, archived: false, member_count: 1, topic_line: "" }] },
    );
    const t = io();
    await main(["chat", "create", "--name", "Acme"], t.io, async () => "");
    await main(["chat", "invite", "acme", "--role", "member", "--max-uses", "3"], t.io, async () => "");
    await main(["chat", "join", "@acme", "inv_abc", "--handle", "bob"], t.io, async () => "");
    await main(["chat", "channels", "acme"], t.io, async () => "");
    expect(calls.map((c) => [c.method, c.url.replace("https://x.test", ""), c.body])).toEqual([
      ["POST", "/v1/chat/workspaces", { name: "Acme" }],
      ["POST", "/v1/chat/acme/invites", { role: "member", max_uses: 3 }],
      ["POST", "/v1/chat/acme/join", { code: "inv_abc", handle: "bob" }],
      ["GET", "/v1/chat/acme/channels", undefined],
    ]);
    expect(t.out).toEqual(["created workspace @acme with #general", "inv_abc", "joined @acme as @bob (member)", "#general  2 members  — hi", "#secret (private)  1 members"]);
  });

  it("prints history and threads", async () => {
    const calls = server({ messages: [MSG], has_more: true });
    const t = io();
    expect(await main(["chat", "history", "acme/general", "--limit", "1"], t.io, async () => "")).toBe(0);
    expect(calls[0]!.url).toBe("https://x.test/v1/chat/acme/channels/general/messages?limit=1");
    expect(t.out[0]).toBe("[12:03] @bob: Deployed :rocket:  · (edited) · 2 replies · :tada: 1   01JD5Z8W3V6X0M3K9Q2T4R7B1C");
    expect(t.out[1]).toBe("… older: --before 01JD5Z8W3V6X0M3K9Q2T4R7B1C");
    expect(formatMessage({ ...MSG, deleted_at: 1, message: undefined, reactions: [], reply_count: 0 })).toContain("(message deleted)");
  });

  it("edits, deletes, reacts and pins", async () => {
    const calls = server({}, {}, {}, {}, {});
    const t = io();
    const id = "01JD5Z8W3V6X0M3K9Q2T4R7B1C";
    await main(["chat", "edit", "acme/general", id, "fixed"], t.io, async () => "");
    await main(["chat", "react", "acme/general", id, "👍"], t.io, async () => "");
    await main(["chat", "react", "acme/general", id, ":tada:", "--remove"], t.io, async () => "");
    await main(["chat", "pin", "acme/general", id], t.io, async () => "");
    await main(["chat", "delete", "acme/general", id], t.io, async () => "");
    expect(calls.map((c) => `${c.method} ${c.url.replace("https://x.test/v1/chat/acme/channels/general/messages/", "")}`)).toEqual([
      `PATCH ${id}`, `PUT ${id}/reactions/%F0%9F%91%8D`, `DELETE ${id}/reactions/%3Atada%3A`, `PUT ${id}/pin`, `DELETE ${id}`,
    ]);
  });

  it("opens a DM and posts to it", async () => {
    const calls = server({ id: "abcdefghijklmnopqrstuvwxyz", topic: "@acme/d_abcdefghijklmnopqrstuvwxyz", members: ["alice", "bob"] }, { id: "01JD0000000000000000000003" });
    const t = io();
    await main(["chat", "dm", "acme", "@bob", "psst"], t.io, async () => "");
    expect(calls[0]!.body).toEqual({ members: ["bob"] });
    expect(calls[1]!.url).toBe("https://x.test/v1/chat/acme/dms/abcdefghijklmnopqrstuvwxyz/messages");
    expect(t.out).toEqual(["posted 01JD0000000000000000000003 to acme/dm:abcdefghijklmnopqrstuvwxyz"]);
  });

  it("ChatClient sends Idempotency-Key and history queries", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const chat = new ChatClient({ request: async (method, path, _b, headers) => { calls.push({ url: `${method} ${path}`, headers: headers ?? {} }); return {} as never; } });
    await chat.post("@acme", { channel: "general" }, "hi", { idempotencyKey: "k1" });
    await chat.history("acme", { channel: "general" }, { thread: "01JD5Z8W3V6X0M3K9Q2T4R7B1C", limit: 10 });
    expect(calls).toEqual([
      { url: "POST /v1/chat/acme/channels/general/messages", headers: { "idempotency-key": "k1" } },
      { url: "GET /v1/chat/acme/channels/general/messages?thread=01JD5Z8W3V6X0M3K9Q2T4R7B1C&limit=10", headers: {} },
    ]);
  });
});
