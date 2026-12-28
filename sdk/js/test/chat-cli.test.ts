// `subetha chat` and ChatClient: the REST calls they make and what they print.
import { afterEach, describe, expect, it, vi } from "vitest";
import { main, type Config } from "../src/cli.ts";
import { formatMessage, parseRoom, parseWhen } from "../src/chat-cli-shared.ts";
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
    calls.push({ method: init.method ?? "GET", url, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body, headers: init.headers as Record<string, string> });
    return new Response(JSON.stringify(bodies.shift() ?? {}), { status: 200 });
  }));
  return calls;
}

const MSG = { id: "01JD5Z8W3V6X0M3K9Q2T4R7B1C", topic: "@acme/c_general", time: 1733313780, kind: "post", from: { handle: "bob", kind: "human" }, message: "Deployed :rocket:", reply_count: 2, edited_at: 1733313800, reactions: [{ emoji: ":tada:", count: 1, accounts: ["acct_x"] }] };

describe("subetha chat", () => {
  it("parses times", () => {
    expect(parseWhen("90s")).toEqual({ in_s: 90 });
    expect(parseWhen("2h")).toEqual({ in_s: 7200 });
    expect(parseWhen("1d")).toEqual({ in_s: 86400 });
    expect(parseWhen("1767000000")).toEqual({ at: 1767000000 });
    expect(parseWhen("2026-12-24T09:00:00Z")).toEqual({ at: "2026-12-24T09:00:00Z" });
    expect(() => parseWhen("soon")).toThrow(/30m/);
  });

  it("reads unreads, marks read, sets levels, follows, reminds and schedules", async () => {
    const calls = server(
      { inbox: "@acme/m-bob_inbox", rooms: [{ room: "c_general", kind: "channel", channel: "general", level: "follow", unread: 3, mentions: 1, threads: 0 }, { room: "c_random", kind: "channel", channel: "random", level: "mute", unread: 0, mentions: 0, threads: 2 }] },
      { acked: 1 },
      { level: "mute" },
      { thread: "01JD0000000000000000000001", following: false },
      { id: "rem_1", at: 1767000000, text: "ship it", state: "pending" },
      { id: "sched_1", at: 1767003600, room: "c_general", message: "morning", state: "pending" },
      { scheduled: [{ id: "sched_1", at: 1767003600, room: "c_general", message: "morning", state: "failed", error: "this channel is archived" }] },
    );
    const t = io();
    const run = (...a: string[]) => main(["chat", ...a], t.io, async () => "");
    await run("unreads", "acme");
    await run("read", "acme/general", "01JD0000000000000000000002");
    await run("level", "acme/random", "mute");
    await run("follow", "acme/general", "01JD0000000000000000000001", "--remove");
    await run("remind", "acme", "2h", "ship", "it", "--room", "acme/general", "--message", "01JD0000000000000000000001");
    await run("post", "acme/general", "morning", "--at", "1767003600");
    await run("scheduled", "acme", "--all");
    expect(calls.map((c) => [c.method, c.url.replace("https://x.test", ""), c.body])).toEqual([
      ["GET", "/v1/chat/acme/me/unreads", undefined],
      ["PUT", "/v1/chat/acme/channels/general/read", { id: "01JD0000000000000000000002" }],
      ["PUT", "/v1/chat/acme/channels/random/level", { level: "mute" }],
      ["DELETE", "/v1/chat/acme/channels/general/messages/01JD0000000000000000000001/follow", undefined],
      ["POST", "/v1/chat/acme/me/reminders", { in_s: 7200, text: "ship it", channel: "general", message_id: "01JD0000000000000000000001" }],
      ["POST", "/v1/chat/acme/channels/general/messages", { message: "morning", content_type: "text/x-subetha-markdown", send_at: 1767003600 }],
      ["GET", "/v1/chat/acme/me/scheduled?all=1", undefined],
    ]);
    expect(t.out).toEqual([
      "#general  3 unread · 1 mentions",
      "#random  2 thread replies · mute",
      "inbox: @acme/m-bob_inbox",
      "read (1 notification acknowledged)",
      "muted #random",
      "not following thread 01JD0000000000000000000001",
      "reminder rem_1 at 2025-12-29 09:20Z: ship it",
      "scheduled sched_1 for 2025-12-29 10:20Z",
      "2025-12-29 10:20Z  #general: morning  (failed: this channel is archived)   sched_1",
    ]);
  });

  it("reads and sets policies, consents and reads the audit log", async () => {
    const eff = (o: Record<string, unknown>) => ({ enabled: true, locked: false, decided_by: "operator", consent_scope: null, consent_rule: null, ignored: [], ...o });
    const calls = server(
      { workspace: "acme", channel: "ops", can_edit: true, mechanisms: [
        { id: "bots_post", operator: null, workspace: null, channel: null, effective: eff({}), applies: true },
        { id: "mention_channel", operator: null, workspace: "deny", channel: "allow", effective: eff({ decided_by: "channel", consent_scope: "channel", consent_rule: "member" }), applies: false, reason: "@channel and @everyone mentions (mention_channel) is on in this channel only for members who accept it", accepted: false, accepted_count: 2, of: 3 },
        { id: "video_upload", operator: "forbid", workspace: null, channel: null, effective: eff({ enabled: false, locked: true }), applies: false, reason: "Video uploads (video_upload) is forbidden on this relay" },
      ] },
      { changes: [{ mechanism: "mention_channel", from: "inherit", to: "allow" }], policy: {} },
      {},
      {},
      { entries: [{ id: 2, time: 1767000000000, actor: "acct_x", actor_handle: "bob", action: "consent.accept", scope: "c_ops", mechanism: "mention_channel", detail: { version: 1 } }, { id: 1, time: 1766999000000, actor: "acct_y", actor_handle: "acme", action: "policy.set", scope: "workspace", mechanism: "mention_channel", detail: { from: "inherit", to: "deny" } }], has_more: false },
      {},
      {},
    );
    const t = io();
    const run = (...a: string[]) => main(["chat", ...a], t.io, async () => "");
    await run("policy", "acme/ops");
    await run("policy", "set", "acme/ops", "mention_channel=allow");
    await run("policy", "accept", "acme/ops", "mention_channel");
    await run("policy", "withdraw", "acme", "paid_escalation");
    await run("policy", "audit", "acme");
    await run("join", "acme", "inv_x", "--accept", "bots_post,paid_escalation");
    await run("channel", "join", "acme/ops", "--accept", "mention_channel");
    expect(calls.map((c) => [c.method, c.url.replace("https://x.test", ""), c.body])).toEqual([
      ["GET", "/v1/chat/acme/channels/ops/policy", undefined],
      ["PUT", "/v1/chat/acme/channels/ops/policy", { mechanisms: { mention_channel: "allow" } }],
      ["POST", "/v1/chat/acme/channels/ops/policy/consent", { mechanisms: ["mention_channel"] }],
      ["DELETE", "/v1/chat/acme/policy/consent/paid_escalation", undefined],
      ["GET", "/v1/chat/acme/policy/audit", undefined],
      ["POST", "/v1/chat/acme/join", { code: "inv_x", accept: ["bots_post", "paid_escalation"] }],
      ["POST", "/v1/chat/acme/channels/ops/members", { accept: ["mention_channel"] }],
    ]);
    expect(t.out.slice(0, 7)).toEqual([
      "mention_channel          opt-in (member, 2/3 accepted)  [channel]  — @channel and @everyone mentions (mention_channel) is on in this channel only for members who accept it",
      "video_upload             forbidden  [operator]  — Video uploads (video_upload) is forbidden on this relay",
      "mention_channel: inherit → allow",
      "accepted mention_channel in #ops",
      "withdrew paid_escalation",
      "2025-12-29T09:20:00.000Z  @bob  #ops: accepted mention_channel",
      "2025-12-29T09:03:20.000Z  @acme  workspace: set mention_channel inherit → deny",
    ]);
  });

  it("registers, lists, runs and answers slash commands", async () => {
    const CMD = { name: "deploy", description: "Deploy", usage: "<staging|prod>", args: null, handler: { type: "webhook", url: "https://hooks.example.com/deploy" }, channel: "ops", topic: "@acme/k_deploy", bot: "deploybot", created_by: "acme", created_at: 1, updated_at: 1, secret: "whsec_x" };
    const calls = server(
      CMD,
      { commands: [CMD], system: [{ name: "remind", usage: "WHEN TEXT", description: "Remind yourself", where: "any" }] },
      { command: "deploy", id: "01JD5Z8W3V6X0M3K9Q2T4R7B1C", handler: "webhook", response: { message: "Deploying to prod", visibility: "ephemeral", content_type: "text/plain" } },
      { command: "shrug", ephemeral: "Posted." },
      { command: "deploy", id: "01JD5Z8W3V6X0M3K9Q2T4R7B1D", handler: "topic" },
      { id: "01JD5Z8W3V6X0M3K9Q2T4R7B1E", command: "01JD5Z8W3V6X0M3K9Q2T4R7B1D", visibility: "in_channel" },
      { deleted: true },
    );
    const t = io();
    const run = (...a: string[]) => main(["chat", ...a], t.io, async () => "");
    await run("command", "set", "acme", "/deploy", "--description", "Deploy", "--webhook", "https://hooks.example.com/deploy", "--bot", "@deploybot", "--channel", "#ops");
    await run("commands", "acme", "--all");
    await run("run", "acme/ops", "/deploy", "prod");
    await run("run", "acme/general", "shrug", "ok");
    await run("run", "acme/ops", "/deploy", "staging", "--thread", "01JD5Z8W3V6X0M3K9Q2T4R7B1C");
    await run("respond", "acme", "deploy", "01JD5Z8W3V6X0M3K9Q2T4R7B1D", "Done", "--in-channel");
    await run("command", "delete", "acme", "deploy");
    expect(calls.map((c) => [c.method, c.url.replace("https://x.test", ""), c.body])).toEqual([
      ["PUT", "/v1/chat/acme/commands/deploy", { description: "Deploy", bot: "deploybot", channel: "ops", handler: { type: "webhook", url: "https://hooks.example.com/deploy" } }],
      ["GET", "/v1/chat/acme/commands", undefined],
      ["POST", "/v1/chat/acme/channels/ops/commands", { text: "/deploy prod" }],
      ["POST", "/v1/chat/acme/channels/general/commands", { text: "/shrug ok" }],
      ["POST", "/v1/chat/acme/channels/ops/commands", { text: "/deploy staging", thread: "01JD5Z8W3V6X0M3K9Q2T4R7B1C" }],
      ["POST", "/v1/chat/acme/commands/deploy/responses/01JD5Z8W3V6X0M3K9Q2T4R7B1D", { message: "Done", visibility: "in_channel", content_type: "text/x-subetha-markdown" }],
      ["DELETE", "/v1/chat/acme/commands/deploy", undefined],
    ]);
    expect(t.out).toEqual([
      "/deploy <staging|prod>  → webhook https://hooks.example.com/deploy; invocations on @acme/k_deploy",
      "secret: whsec_x  (signs webhook calls and response URLs; shown once)",
      "/deploy <staging|prod>  — Deploy  [webhook, #ops, @deploybot]",
      "/remind WHEN TEXT  — Remind yourself  [built in]",
      "Deploying to prod",
      "Posted.",
      "/deploy sent (01JD5Z8W3V6X0M3K9Q2T4R7B1D); its handler answers in chat",
      "answered 01JD5Z8W3V6X0M3K9Q2T4R7B1D (in_channel)",
      "deleted /deploy",
    ]);
  });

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

  it("creates a workspace on an explicitly named handle", async () => {
    const calls = server({ workspace: { workspace: "example" }, general: { name: "general" } });
    const t = io();
    expect(await main(["chat", "create", "@example"], t.io, async () => "")).toBe(0);
    expect(calls[0]?.body).toEqual({ workspace: "@example" });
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

  it("uploads files and posts them as attachments", async () => {
    const up = { id: "f1", name: "clip.mp4", type: "video/mp4", size: 3, url: "https://x.test/file/f1/clip.mp4", expires: 9 };
    const img = { id: "f2", name: "a.png", type: "image/png", size: 4, url: "https://x.test/file/f2/a.png", expires: 9, width: 8, height: 6 };
    const calls = server(up, img, { id: "01JD0000000000000000000004" }, up);
    const t = io();
    const files: Record<string, Uint8Array> = { "/tmp/clip.mp4": new Uint8Array([1, 2, 3]), "/tmp/a.png": new Uint8Array([1, 2, 3, 4]) };
    const fio = { ...t.io, readFile: async (p: string) => ({ name: p.split("/").pop()!, bytes: files[p]! }) };
    expect(await main(["chat", "post", "acme/general", "--file", "/tmp/clip.mp4,/tmp/a.png"], fio, async () => { throw new Error("no stdin with --file"); })).toBe(0);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST https://x.test/v1/chat/acme/uploads?name=clip.mp4",
      "POST https://x.test/v1/chat/acme/uploads?name=a.png",
      "POST https://x.test/v1/chat/acme/channels/general/messages",
    ]);
    expect(calls[0]!.body).toEqual(new Uint8Array([1, 2, 3]));
    expect(calls[0]!.headers).toMatchObject({ authorization: "Bearer se_x", "content-type": "application/octet-stream" });
    expect(calls[2]!.body).toEqual({
      message: "", content_type: "text/x-subetha-markdown",
      attachments: [{ name: "clip.mp4", url: up.url, type: "video/mp4", size: 3 }, { name: "a.png", url: img.url, type: "image/png", size: 4, width: 8, height: 6 }],
    });
    await main(["chat", "upload", "acme", "/tmp/clip.mp4"], fio, async () => "");
    expect(t.out).toEqual(["posted 01JD0000000000000000000004", `${up.url}  (video/mp4, 3 bytes; attach within an hour)`]);
    expect(formatMessage({ ...MSG, attachments: [{ name: "clip.mp4", url: up.url }], reactions: [], reply_count: 0, edited_at: undefined })).toContain("Deployed :rocket: [clip.mp4]");
    expect(await main(["chat", "upload", "acme", "/tmp/clip.mp4"], { ...t.io }, async () => "")).toBe(2);
    expect(t.err.at(-1)).toMatch(/filesystem access/);
  });

  it("manages custom emoji", async () => {
    const calls = server({ name: "partyparrot", url: "https://x.test/file/e1/partyparrot.gif" }, { emoji: [{ name: "partyparrot", url: "https://x.test/file/e1/partyparrot.gif" }] }, { removed: true });
    const t = io();
    const fio = { ...t.io, readFile: async () => ({ name: "p.gif", bytes: new Uint8Array([0x47, 0x49, 0x46]) }) };
    await main(["chat", "emoji", "add", "acme", ":partyparrot:", "p.gif"], fio, async () => "");
    await main(["chat", "emoji", "acme"], fio, async () => "");
    await main(["chat", "emoji", "remove", "acme", "partyparrot"], fio, async () => "");
    expect(calls.map((c) => `${c.method} ${c.url.replace("https://x.test", "")}`)).toEqual(["PUT /v1/chat/acme/emoji/partyparrot", "GET /v1/chat/acme/emoji", "DELETE /v1/chat/acme/emoji/partyparrot"]);
    expect(t.out).toEqual(["added :partyparrot:", ":partyparrot:  https://x.test/file/e1/partyparrot.gif", "removed :partyparrot:"]);
  });

  it("ChatClient needs a byte-capable transport for files", () => {
    const chat = new ChatClient({ request: async () => ({}) as never });
    expect(() => chat.upload("acme", { name: "a", bytes: new Uint8Array() })).toThrow(/can't send files/);
  });

  it("makes feeds and webhooks, completes, and writes messages in $EDITOR", async () => {
    const urls = { rss: "https://x.test/v1/chat/acme/feeds/sfeed_x/rss", atom: "https://x.test/v1/chat/acme/feeds/sfeed_x/atom", json: "https://x.test/v1/chat/acme/feeds/sfeed_x/json" };
    const calls = server(
      { id: "F1", scope: "room", channel: "general", title: "#general in @acme", token: "sfeed_x", urls },
      { id: "F2", scope: "inbox", title: "inbox", token: "sfeed_y", urls },
      { feeds: [{ id: "F1", scope: "room", title: "#general in @acme", revoked: false, last_read_at: null }] },
      { id: "F1", revoked: true },
      { id: "W1", direction: "incoming", channel: "general", bot: "ci", url: "https://x.test/v1/chat/acme/hooks/shook_x" },
      { id: "W2", direction: "outgoing", channel: "ops", url: "https://example.com/h", format: "slack", secret: "whsec_s" },
      { webhooks: [{ id: "W2", direction: "outgoing", name: "Outgoing webhook", channel: "ops", url: "https://example.com/h", format: "slack", triggers: ["!build"], disabled: false, last_status: "ok (HTTP 200)" }] },
      { id: "W2", disabled: true },
      { kind: "channel", items: [{ label: "#general", insert: "#general", detail: "12 members", description: "Everything" }] },
      { id: "01JD0000000000000000000009" },
    );
    const t = io();
    let edited = "";
    const eio = { ...t.io, editText: async (initial: string) => { edited = initial; return `${initial}\n\nwith **more**\n\n`; } };
    const run = (...a: string[]) => main(["chat", ...a], eio, async () => "");
    expect(await run("feed", "acme/general")).toBe(0);
    await run("feed", "acme", "--inbox");
    await run("feeds", "acme");
    await run("feed", "revoke", "acme", "F1");
    await run("webhook", "add", "acme/general", "--incoming", "--bot", "@ci");
    await run("webhook", "add", "acme/ops", "--url", "https://example.com/h", "--slack", "--trigger", "!build,!deploy");
    await run("webhooks", "acme");
    await run("webhook", "disable", "acme", "W2");
    await run("complete", "acme", "#gen");
    await run("post", "acme/general", "-e", "Draft");
    expect(calls.map((c) => [c.method, c.url.replace("https://x.test", ""), c.body])).toEqual([
      ["POST", "/v1/chat/acme/feeds", { channel: "general" }],
      ["POST", "/v1/chat/acme/feeds", { scope: "inbox" }],
      ["GET", "/v1/chat/acme/feeds", undefined],
      ["DELETE", "/v1/chat/acme/feeds/F1", undefined],
      ["POST", "/v1/chat/acme/webhooks", { direction: "incoming", channel: "general", bot: "ci" }],
      ["POST", "/v1/chat/acme/webhooks", { direction: "outgoing", channel: "ops", url: "https://example.com/h", format: "slack", triggers: ["!build", "!deploy"] }],
      ["GET", "/v1/chat/acme/webhooks", undefined],
      ["PATCH", "/v1/chat/acme/webhooks/W2", { disabled: true }],
      ["GET", "/v1/chat/acme/complete?q=%23gen", undefined],
      ["POST", "/v1/chat/acme/channels/general/messages", { message: "Draft\n\nwith **more**", content_type: "text/x-subetha-markdown" }],
    ]);
    expect(edited).toBe("Draft");
    expect(t.out.slice(0, 4)).toEqual(["#general in @acme (F1); keep these URLs private, they read as you:", `  rss  ${urls.rss}`, `  atom ${urls.atom}`, `  json ${urls.json}`]);
    expect(t.out).toContain("F1  room   #general in @acme");
    expect(t.out).toContain("W1: POST Slack-format JSON to\n  https://x.test/v1/chat/acme/hooks/shook_x\n(posts in #general as @ci; the URL is shown once)");
    expect(t.out).toContain("W2  outgoing Outgoing webhook: #ops → https://example.com/h (slack, triggers !build)  last: ok (HTTP 200)");
    expect(t.out).toContain("#general                 12 members  Everything");
    // An empty edit aborts.
    expect(await main(["chat", "post", "acme/general", "--edit"], { ...t.io, editText: async () => "  \n" }, async () => "")).toBe(2);
    expect(t.err.at(-1)).toBe("error: aborted: the message is empty");
  });
});
