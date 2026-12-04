// SubEtha Chat policies (spec/chat.md §6, CHAT_PLAN.md §7, Phase 5): the operator, workspace,
// channel and message layers, consent, the audit log, and — the phase's exit criterion — that an
// operator `forbid` can't be bypassed through REST, MCP, a webhook or a signed (edge) envelope.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceKeyFromSeed, hexDecode, signEnvelope, ulid, type Envelope } from "@subetha/sdk/protocol";
import type { Env } from "../src/types.ts";
import { signStandardWebhook } from "../src/vendor/devicebasedauth/standard-webhooks.js";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const OPERATOR = { "x-operator-token": "operator-test", "content-type": "application/json" };
const MD = "text/x-subetha-markdown";

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed };
}

const operator = async (mechanisms: Record<string, string | null>, reason?: string) =>
  SELF.fetch(`${BASE}/v1/chat/operator/policy`, { method: "PUT", headers: OPERATOR, body: JSON.stringify({ mechanisms, ...(reason ? { reason } : {}) }) });

afterEach(async () => {
  vi.unstubAllGlobals();
  await E.DB.prepare("DELETE FROM chat_operator_policy").run();
});

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  const carol = await bootstrap(`${ws}-carol`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  expect((await call(carol.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "carol" })).status).toBe(201);
  return { owner, bob, carol, code: inv.body.code as string };
}

const post = (token: string, ws: string, room: string, message: string, extra: Json = {}) => call(token, "POST", `/v1/chat/${ws}/${room}/messages`, { message, ...extra });
const history = async (token: string, ws: string, room: string) => (await call(token, "GET", `/v1/chat/${ws}/${room}/messages`)).body.messages as Json[];
const mech = (view: Json, id: string) => (view.mechanisms as Json[]).find((m) => m.id === id)!;
const poll = async (token: string, topic: string) => {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  return (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope).filter((m) => m.event === "message" || m.event === undefined);
};
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });

describe("the operator layer", () => {
  it("publishes the registry with the operator's states and takes changes only with the operator token", async () => {
    const reg = await (await SELF.fetch(`${BASE}/v1/chat/mechanisms`)).json() as Json;
    expect(reg.version).toBe(1);
    expect(reg.mechanisms.find((m: Json) => m.id === "paid_escalation")).toMatchObject({ default: "deny", operator: "deny", consent: "member" });
    // Link previews are forbidden while the relay isn't set up to fetch them.
    expect(reg.mechanisms.find((m: Json) => m.id === "link_unfurl")).toMatchObject({ operator: "forbid", reason: "not set up on this relay" });

    const a = await bootstrap("chatop1", 1);
    expect((await call(a.token, "PUT", "/v1/chat/operator/policy", { mechanisms: { mention_channel: "forbid" } })).status).toBe(401);
    expect((await operator({ nope: "forbid" })).status).toBe(400);
    expect((await operator({ mention_channel: "inherit" })).status).toBe(400);
    const r = await operator({ mention_channel: "forbid" }, "abuse wave");
    expect(r.status).toBe(200);
    expect(((await r.json()) as Json).mechanisms.find((m: Json) => m.id === "mention_channel")).toMatchObject({ operator: "forbid", reason: "abuse wave" });
    const back = await (await operator({ mention_channel: null })).json() as Json;
    expect(back.mechanisms.find((m: Json) => m.id === "mention_channel")).toMatchObject({ operator: "allow" });
    const log = await E.DB.prepare("SELECT mechanism, state, reason FROM chat_operator_audit ORDER BY id").all();
    expect(log.results.slice(-2)).toEqual([{ mechanism: "mention_channel", state: "forbid", reason: "abuse wave" }, { mechanism: "mention_channel", state: null, reason: null }]);
  });
});

describe("forbid can't be bypassed", () => {
  it("refuses @channel on every surface once the operator forbids it, and a lower layer can't re-enable it", async () => {
    const { owner, bob } = await workspace("pol1");
    expect((await post(bob.token, "pol1", "channels/general", "@channel before")).status).toBe(200);
    expect((await operator({ mention_channel: "forbid" })).status).toBe(200);

    // REST: the chat API.
    const rest = await post(bob.token, "pol1", "channels/general", "@channel standup");
    expect(rest.status).toBe(403);
    expect(rest.body).toMatchObject({ error: "mechanism_off", mechanism: "mention_channel", decided_by: "operator", locked: true });
    expect(rest.body.message).toContain("forbidden on this relay");
    // …the same for an edit that adds one, a reply, and @everyone.
    const plain = (await post(bob.token, "pol1", "channels/general", "plain")).body.id as string;
    expect((await call(bob.token, "PATCH", `/v1/chat/pol1/channels/general/messages/${plain}`, { message: "@everyone edited" })).status).toBe(403);
    expect((await post(bob.token, "pol1", "channels/general", "@channel in a thread", { thread: plain })).status).toBe(403);
    // REST: a plain topic publish of a chat event.
    const raw = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(bob.token, { "content-type": "application/json" }), body: JSON.stringify({ topic: "@pol1/c_general", message: "@channel raw", content_type: MD, chat: { v: 1, kind: "post" } }) });
    expect(raw.status).toBe(403);
    // REST: ntfy-style headers (Markdown via the content type).
    const ntfy = await SELF.fetch(`${BASE}/@pol1/c_general`, { method: "POST", headers: auth(bob.token, { "content-type": MD }), body: "@channel ntfy" });
    expect(ntfy.status).toBe(403);

    // MCP: the publish tool.
    const mcp = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST", headers: auth(bob.token, { "content-type": "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish", arguments: { topic: "@pol1/c_general", message: "@channel via mcp", content_type: MD } } }),
    });
    const out = (await mcp.json()) as Json;
    expect(out.result.isError).toBe(true);
    expect(JSON.stringify(out.result.content)).toContain("mechanism_off");

    // Edge: an envelope signed on a device (as gateways and gossip relays forward them).
    const key = await deviceKeyFromSeed(hexDecode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
    const signed = await signEnvelope({ id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@pol1/c_general", message: "@channel from the field", content_type: MD, hops: 2, chat: { v: 1, kind: "post", mentions: ["channel"] } }, key);
    const edge = await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(bob.token, { "content-type": "application/json" }), body: JSON.stringify(signed) });
    expect(edge.status).toBe(403);
    expect(((await edge.json()) as Json).error).toBe("mechanism_off");

    // Lower layers can't raise it: setting allow is refused, and a stored allow is ignored.
    const ws = await call(owner.token, "PUT", "/v1/chat/pol1/policy", { mechanisms: { mention_channel: "allow" } });
    expect(ws.status).toBe(403);
    expect(ws.body.error).toBe("mechanism_off");
    const view = (await call(bob.token, "GET", "/v1/chat/pol1/channels/general/policy")).body;
    expect(mech(view, "mention_channel")).toMatchObject({ operator: "forbid", applies: false, effective: { enabled: false, locked: true, decided_by: "operator" } });

    // Only the @channel before the switch got through.
    expect((await history(bob.token, "pol1", "channels/general")).filter((m) => String(m.message).includes("@channel") || String(m.message).includes("@everyone"))
      .map((m) => m.message)).toEqual(["@channel before"]);

    // Lifting it works at once (no cache in tests; ~10 s in production).
    await operator({ mention_channel: null });
    expect((await post(bob.token, "pol1", "channels/general", "@channel after")).status).toBe(200);
  });

  it("refuses a bot's webhook deliveries when the operator forbids bots_post", async () => {
    const { owner } = await workspace("pol2");
    // The workspace's own account is its integration: labelled a bot, with a webhook into #general.
    expect((await call(owner.token, "PATCH", "/v1/chat/pol2/members/pol2", { kind: "bot" })).status).toBe(200);
    const src = await call(owner.token, "POST", "/v1/ingest-sources", { provider: "standard", topic: "@pol2/c_general", name: "deploys" });
    expect(src.status).toBe(201);
    const deliver = async (id: string) => {
      const body = JSON.stringify({ type: "deploy.finished", id });
      const headers = await signStandardWebhook({ secret: src.body.secret, id, timestamp: Math.floor(Date.now() / 1000), body });
      return SELF.fetch(src.body.url, { method: "POST", headers, body });
    };
    expect((await deliver("msg_1")).status).toBe(202);
    await operator({ bots_post: "forbid" });
    const refused = await deliver("msg_2");
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as Json).error).toBe("mechanism_off");
    // And the bot can't post by hand either.
    expect((await post(owner.token, "pol2", "channels/general", "hi")).status).toBe(403);
    const msgs = await history(owner.token, "pol2", "channels/general");
    expect(msgs.filter((m) => m.from?.kind === "bot")).toHaveLength(1);
  });

  it("checks a scheduled post again when it fires, and tells its author why it wasn't sent", async () => {
    const { bob } = await workspace("pol3");
    const s = await post(bob.token, "pol3", "channels/general", "@here later", { delay_s: 3600 });
    expect(s.status).toBe(202);
    await operator({ mention_here: "forbid" });
    const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("pol3"));
    await runInDurableObject(stub, (_i, state) => { state.storage.sql.exec("UPDATE scheduled SET at = 0"); });
    await runDurableObjectAlarm(stub);
    const list = (await call(bob.token, "GET", "/v1/chat/pol3/me/scheduled?all=1")).body.scheduled as Json[];
    expect(list[0]).toMatchObject({ state: "failed" });
    expect(list[0]!.error).toContain("mention_here");
    // New ones are refused when scheduled.
    expect((await post(bob.token, "pol3", "channels/general", "@here again", { delay_s: 60 })).status).toBe(403);
  });
});

describe("workspace and channel layers", () => {
  it("lets admins and channel creators set layers, announces changes and keeps an audit log", async () => {
    const { owner, bob, carol } = await workspace("pol4");
    expect((await call(bob.token, "PUT", "/v1/chat/pol4/policy", { mechanisms: { delete_others: "deny" } })).status).toBe(403);
    expect((await call(owner.token, "PUT", "/v1/chat/pol4/policy", { mechanisms: { delete_others: "maybe" } })).status).toBe(400);
    expect((await call(owner.token, "PUT", "/v1/chat/pol4/policy", { mechanisms: { nope: "deny" } })).status).toBe(400);
    const set = await call(owner.token, "PUT", "/v1/chat/pol4/policy", { mechanisms: { delete_others: "deny", edit_after_reply: "deny" } });
    expect(set.status).toBe(200);
    expect(set.body.changes).toEqual([{ mechanism: "delete_others", from: "inherit", to: "deny" }, { mechanism: "edit_after_reply", from: "inherit", to: "deny" }]);
    // Setting the same again changes nothing.
    expect((await call(owner.token, "PUT", "/v1/chat/pol4/policy", { mechanisms: { delete_others: "deny" } })).body.changes).toEqual([]);

    // delete_others: an admin can't remove someone else's message; the author still can delete their own.
    const msg = (await post(bob.token, "pol4", "channels/general", "mine")).body.id as string;
    const del = await call(owner.token, "DELETE", `/v1/chat/pol4/channels/general/messages/${msg}`);
    expect(del.status).toBe(403);
    expect(del.body.message).toContain("off in this workspace");
    // edit_after_reply: no rewriting what replies answered.
    await post(carol.token, "pol4", "channels/general", "+1", { thread: msg });
    expect((await call(bob.token, "PATCH", `/v1/chat/pol4/channels/general/messages/${msg}`, { message: "changed" })).status).toBe(403);
    expect((await call(bob.token, "DELETE", `/v1/chat/pol4/channels/general/messages/${msg}`)).status).toBe(200);

    // A channel's creator sets its layer; others can't.
    expect((await call(bob.token, "POST", "/v1/chat/pol4/channels", { name: "ops" })).status).toBe(201);
    expect((await call(carol.token, "PUT", "/v1/chat/pol4/channels/ops/policy", { mechanisms: { scheduled_messages: "deny" } })).status).toBe(403);
    expect((await call(bob.token, "PUT", "/v1/chat/pol4/channels/ops/policy", { mechanisms: { scheduled_messages: "deny" } })).status).toBe(200);
    expect((await post(bob.token, "pol4", "channels/ops", "later", { delay_s: 60 })).status).toBe(403);
    expect((await post(bob.token, "pol4", "channels/general", "later", { delay_s: 60 })).status).toBe(202);

    // Changes are announced as relay system events.
    const general = await history(carol.token, "pol4", "channels/general");
    const sys = general.find((m) => m.kind === "system")!;
    expect(sys).toMatchObject({ from: { handle: "chat", kind: "gateway" } });
    expect(sys.message).toMatch(/^@pol4 set .+ \(delete_others\) to deny for the workspace\.\n@pol4 set .+ \(edit_after_reply\) to deny for the workspace\.$/);
    expect((await history(carol.token, "pol4", "channels/ops")).find((m) => m.kind === "system")!.message).toContain("scheduled_messages) to deny in this channel");

    // The audit log (admins).
    expect((await call(bob.token, "GET", "/v1/chat/pol4/policy/audit")).status).toBe(403);
    const audit = (await call(owner.token, "GET", "/v1/chat/pol4/policy/audit")).body;
    expect(audit.entries.map((e: Json) => [e.action, e.scope, e.mechanism, e.actor_handle])).toEqual([
      ["policy.set", "c_ops", "scheduled_messages", "bob"],
      ["policy.set", "workspace", "edit_after_reply", "pol4"],
      ["policy.set", "workspace", "delete_others", "pol4"],
    ]);
    expect((await call(owner.token, "GET", "/v1/chat/pol4/policy/audit?channel=ops")).body.entries).toHaveLength(1);
  });

  it("narrows with the message layer: chat.deny is validated, stored and returned", async () => {
    const { bob } = await workspace("pol5");
    const id = (await post(bob.token, "pol5", "channels/general", "see https://example.com", { deny: ["link_unfurl", "external_images"] })).body.id as string;
    expect((await call(bob.token, "GET", `/v1/chat/pol5/channels/general/messages/${id}`)).body.deny).toEqual(["link_unfurl", "external_images"]);
    expect((await post(bob.token, "pol5", "channels/general", "x", { deny: ["Not An Id"] })).status).toBe(400);
    // A message can't use what it denied itself.
    const self = await post(bob.token, "pol5", "channels/general", "@here hi", { deny: ["mention_here"] });
    expect(self.status).toBe(403);
    expect(self.body.message).toContain("by this message");
  });

  it("gates media by type and size at upload and at posting", async () => {
    const { owner, bob } = await workspace("pol6");
    await call(owner.token, "PUT", "/v1/chat/pol6/policy", { mechanisms: { video_upload: "forbid" } });
    const up = await SELF.fetch(`${BASE}/v1/chat/pol6/uploads?name=clip.mp4`, { method: "POST", headers: auth(bob.token, { "content-type": "video/mp4" }), body: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]) });
    expect(up.status).toBe(403);
    expect(((await up.json()) as Json).mechanism).toBe("video_upload");
    // A video attachment hosted elsewhere is refused at posting too.
    const ext = await post(bob.token, "pol6", "channels/general", "", { attachments: [{ name: "clip.mp4", url: "https://cdn.example.com/clip.mp4", type: "video/mp4" }] });
    expect(ext.status).toBe(403);
  });
});

describe("consent", () => {
  it("applies a channel opt-in only to members who accept it, and joining means accepting", async () => {
    const { owner, bob, carol } = await workspace("pol7");
    // The workspace turns @channel off; #ops opts back in with consent (rule: member).
    await call(owner.token, "PUT", "/v1/chat/pol7/policy", { mechanisms: { mention_channel: "deny" } });
    expect((await post(bob.token, "pol7", "channels/general", "@channel nope")).body.message).toContain("off in this workspace");
    expect((await call(owner.token, "POST", "/v1/chat/pol7/channels", { name: "ops" })).status).toBe(201);
    const set = await call(owner.token, "PUT", "/v1/chat/pol7/channels/ops/policy", { mechanisms: { mention_channel: "allow" } });
    expect(set.status).toBe(200);
    // The admin who opted in accepted it themselves.
    expect(mech(set.body.policy, "mention_channel")).toMatchObject({ applies: true, accepted: true, accepted_count: 1, of: 1, effective: { consent_scope: "channel", consent_rule: "member" } });
    expect((await history(owner.token, "pol7", "channels/ops")).find((m) => m.kind === "system")!.message).toContain("It applies only to members who accept it. Risk: Mass notification");

    // Discovery shows the opt-in; joining without accepting is refused.
    const listed = (await call(bob.token, "GET", "/v1/chat/pol7/channels")).body.channels.find((c: Json) => c.name === "ops");
    expect(listed.opt_ins).toEqual(["mention_channel"]);
    const join = await call(bob.token, "POST", "/v1/chat/pol7/channels/ops/members", {});
    expect(join.status).toBe(409);
    expect(join.body).toMatchObject({ error: "consent_required", mechanisms: [expect.objectContaining({ id: "mention_channel", risk: expect.any(String) })] });
    expect((await call(bob.token, "POST", "/v1/chat/pol7/channels/ops/members", { accept: ["mention_channel"] })).status).toBe(201);
    expect(mech((await call(bob.token, "GET", "/v1/chat/pol7/channels/ops/policy")).body, "mention_channel")).toMatchObject({ applies: true, accepted: true, accepted_count: 2, of: 2 });

    // Carol is added by the owner without accepting: she can't @channel, and isn't paged by it.
    expect((await call(owner.token, "POST", "/v1/chat/pol7/channels/ops/members", { handle: "carol" })).status).toBe(201);
    const carolView = mech((await call(carol.token, "GET", "/v1/chat/pol7/channels/ops/policy")).body, "mention_channel");
    expect(carolView).toMatchObject({ applies: false, accepted: false, accepted_count: 2, of: 3 });
    expect(carolView.reason).toContain("only for members who accept it");
    expect((await post(carol.token, "pol7", "channels/ops", "@channel me too")).status).toBe(403);
    const ping = await post(bob.token, "pol7", "channels/ops", "@channel deploy at 5");
    expect(ping.status).toBe(200);
    const ownerInbox = "@pol7/m-pol7_inbox";
    await until(async () => expect((await poll(owner.token, ownerInbox)).some((m) => m.message === "@channel deploy at 5")).toBe(true));
    expect((await call(carol.token, "GET", "/v1/chat/pol7/me/unreads")).body.rooms.find((r: Json) => r.channel === "ops")).toMatchObject({ mentions: 0 });

    // Accepting turns it on for her; withdrawing turns it off at once.
    expect((await call(carol.token, "POST", "/v1/chat/pol7/channels/ops/policy/consent", { mechanisms: ["mention_channel"] })).status).toBe(200);
    expect((await post(carol.token, "pol7", "channels/ops", "@channel now me")).status).toBe(200);
    expect((await call(carol.token, "DELETE", "/v1/chat/pol7/channels/ops/policy/consent/mention_channel")).status).toBe(200);
    expect((await post(carol.token, "pol7", "channels/ops", "@channel again")).status).toBe(403);
    // Consenting to something that doesn't ask is refused.
    expect((await call(carol.token, "POST", "/v1/chat/pol7/channels/ops/policy/consent", { mechanisms: ["bots_post"] })).status).toBe(400);

    // Turning it off and on again asks everyone afresh.
    await call(owner.token, "PUT", "/v1/chat/pol7/channels/ops/policy", { mechanisms: { mention_channel: "inherit" } });
    await call(owner.token, "PUT", "/v1/chat/pol7/channels/ops/policy", { mechanisms: { mention_channel: "allow" } });
    expect(mech((await call(bob.token, "GET", "/v1/chat/pol7/channels/ops/policy")).body, "mention_channel")).toMatchObject({ applies: false, accepted: false, accepted_count: 1 });

    const audit = (await call(owner.token, "GET", "/v1/chat/pol7/policy/audit?channel=ops")).body.entries.map((e: Json) => `${e.action}:${e.actor_handle}`);
    expect(audit).toEqual(expect.arrayContaining(["consent.accept:bob", "consent.accept:carol", "consent.withdraw:carol"]));
  });

  it("applies a unanimous opt-in only once every member has accepted, and asks new members when they join", async () => {
    const { owner, bob, carol, code } = await workspace("pol8");
    // The operator denies bots_post (rule: unanimous); the workspace allows it, with everyone's consent.
    await operator({ bots_post: "deny" });
    await call(owner.token, "PUT", "/v1/chat/pol8/policy", { mechanisms: { bots_post: "allow" } });
    expect((await call(owner.token, "PATCH", "/v1/chat/pol8/members/bob", { kind: "bot" })).status).toBe(200);
    const off = await post(bob.token, "pol8", "channels/general", "beep");
    expect(off.status).toBe(403);
    expect(off.body.message).toContain("only once every member has accepted it");
    await call(bob.token, "POST", "/v1/chat/pol8/policy/consent", { mechanisms: ["bots_post"] });
    expect((await post(bob.token, "pol8", "channels/general", "beep")).status).toBe(403);
    await call(carol.token, "POST", "/v1/chat/pol8/policy/consent", { mechanisms: ["bots_post"] });
    expect((await post(bob.token, "pol8", "channels/general", "beep")).status).toBe(200);

    // A newcomer must accept the workspace's opt-ins to join.
    const dave = await bootstrap("pol8-dave", 1);
    const no = await call(dave.token, "POST", "/v1/chat/pol8/join", { code, handle: "dave" });
    expect(no.status).toBe(409);
    expect(no.body.mechanisms.map((m: Json) => m.id)).toEqual(["bots_post"]);
    expect((await call(dave.token, "POST", "/v1/chat/pol8/join", { code, handle: "dave", accept: ["bots_post"] })).status).toBe(201);
    expect((await post(bob.token, "pol8", "channels/general", "still beeping")).status).toBe(200);
    // One withdrawal stops it for everyone.
    await call(dave.token, "DELETE", "/v1/chat/pol8/policy/consent/bots_post");
    expect((await post(bob.token, "pol8", "channels/general", "beep?")).status).toBe(403);
  });

  it("needs guests enabled in a channel before an admin adds a guest", async () => {
    const { owner } = await workspace("pol9");
    await operator({ guests: "forbid" });
    expect((await call(owner.token, "POST", "/v1/chat/pol9/invites", { role: "guest" })).status).toBe(403);
    await operator({ guests: null });
    const inv = await call(owner.token, "POST", "/v1/chat/pol9/invites", { role: "guest" });
    const guest = await bootstrap("pol9-guest", 1);
    await call(guest.token, "POST", "/v1/chat/pol9/join", { code: inv.body.code, handle: "guest" });
    await call(owner.token, "POST", "/v1/chat/pol9/channels", { name: "vendor" });
    const add = await call(owner.token, "POST", "/v1/chat/pol9/channels/vendor/members", { handle: "guest" });
    expect(add.status).toBe(403);
    expect(add.body.mechanism).toBe("guests");
    await call(owner.token, "PUT", "/v1/chat/pol9/channels/vendor/policy", { mechanisms: { guests: "allow" } });
    // Only the owner is in #vendor, and they accepted by opting in.
    expect((await call(owner.token, "POST", "/v1/chat/pol9/channels/vendor/members", { handle: "guest" })).status).toBe(201);
  });
});
