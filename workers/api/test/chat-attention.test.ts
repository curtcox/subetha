// SubEtha Chat Phase 4 (CHAT_PLAN.md §9, spec/chat.md §8): unreads, follow/mute/ignore, thread
// follows, notifications in each member's inbox topic, ack-on-read stopping escalation, the
// member paying their own SMS, reminders with an iCalendar feed, and scheduled posts.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope } from "@subetha/sdk/protocol";
import { processJob } from "../src/delivery/consumer.ts";
import { topicStub } from "../src/durable/topic.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
afterEach(() => vi.unstubAllGlobals());

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}

const poll = async (token: string, topic: string) => {
  const r = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(token) });
  if (r.status !== 200) return { status: r.status, messages: [] as Envelope[] };
  return { status: 200, messages: (await r.text()).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Envelope).filter((m) => m.event === "message" || m.event === undefined) };
};

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  return { owner, bob, code: inv.body.code as string };
}

const post = async (token: string, ws: string, room: string, message: string, extra: Json = {}) => {
  const r = await call(token, "POST", `/v1/chat/${ws}/${room}/messages`, { message, ...extra });
  expect(r.status).toBe(200);
  return r.body.id as string;
};

const unreads = async (token: string, ws: string) => (await call(token, "GET", `/v1/chat/${ws}/me/unreads`)).body as { inbox: string; rooms: Json[] };
const room = async (token: string, ws: string, channel: string) => (await unreads(token, ws)).rooms.find((r) => r.channel === channel)!;
/** Activity reaches the workspace after the publish returns (TopicDO waitUntil). */
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });

describe("chat unreads and notifications", () => {
  it("counts unreads and mentions, notifies the member's inbox, and acknowledges on read", async () => {
    const { owner, bob } = await workspace("att1");
    const u0 = await unreads(bob.token, "att1");
    expect(u0.inbox).toBe("@att1/m-bob_inbox");
    expect(u0.rooms).toEqual([expect.objectContaining({ channel: "general", kind: "channel", level: "follow", unread: 0, mentions: 0 })]);

    await post(owner.token, "att1", "channels/general", "hello all");
    const mention = await post(owner.token, "att1", "channels/general", "@bob can you look?");
    await until(async () => expect(await room(bob.token, "att1", "general")).toMatchObject({ unread: 2, mentions: 1, last_id: mention }));
    // The poster's own messages are never unread for them.
    expect(await room(owner.token, "att1", "general")).toMatchObject({ unread: 0, mentions: 0 });

    // The inbox holds the notification, from the relay, readable by bob alone.
    const inbox = await poll(bob.token, "@att1/m-bob_inbox");
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0]).toMatchObject({
      title: "@att1 mentioned you in #general", message: "@bob can you look?", priority: 4, tags: ["chat", "mention"],
      click: `${E.BASE_URL}/chat/@att1/general/${mention}`, from: { handle: "chat", kind: "gateway" },
      chat: { kind: "notify", reason: "mention", room: "c_general", target: mention, by: "att1" },
    });
    expect((await poll(owner.token, "@att1/m-bob_inbox")).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/@att1/m-bob_inbox`, { method: "POST", body: "spoof", headers: auth(bob.token) })).status).toBe(403);

    // Reading up to the mention acks its notification, which stops any escalation.
    const read = await call(bob.token, "PUT", "/v1/chat/att1/channels/general/read", { id: mention });
    expect(read.body).toEqual({ acked: 1 });
    expect(await room(bob.token, "att1", "general")).toMatchObject({ unread: 0, mentions: 0, last_read: mention });
    expect(await topicStub(E, "@att1/m-bob_inbox").isAcked(inbox.messages[0]!.id!)).toBe(true);
    // Cursors only move forward.
    const first = await post(owner.token, "att1", "channels/general", "later");
    await until(async () => expect((await room(bob.token, "att1", "general")).unread).toBe(1));
    await call(bob.token, "PUT", "/v1/chat/att1/channels/general/read", { id: first });
    await call(bob.token, "PUT", "/v1/chat/att1/channels/general/read", { id: mention });
    expect((await room(bob.token, "att1", "general")).last_read).toBe(first);

    // A deleted message is no longer unread.
    const gone = await post(owner.token, "att1", "channels/general", "oops");
    await until(async () => expect((await room(bob.token, "att1", "general")).unread).toBe(1));
    expect((await call(owner.token, "DELETE", `/v1/chat/att1/channels/general/messages/${gone}`)).status).toBe(200);
    await until(async () => expect((await room(bob.token, "att1", "general")).unread).toBe(0));
  });

  it("follows threads: authors and repliers are notified of replies until they unfollow", async () => {
    const { owner, bob } = await workspace("att2");
    const root = await post(owner.token, "att2", "channels/general", "plan for Friday?");
    const r1 = await post(bob.token, "att2", "channels/general", "I'm in", { thread: root });
    // The root's author follows it and hears about the reply; replies aren't main-list unreads.
    await until(async () => expect(await room(owner.token, "att2", "general")).toMatchObject({ threads: 1, mentions: 0, unread: 0 }));
    const n = (await poll(owner.token, "@att2/m-att2_inbox")).messages[0]!;
    expect(n).toMatchObject({ title: "@bob replied to a thread in #general", click: `${E.BASE_URL}/chat/@att2/general/${root}?reply=${r1}`, chat: { reason: "thread", thread: root } });

    // Reading the thread acks its notifications (so does replying in it).
    expect((await call(owner.token, "PUT", "/v1/chat/att2/channels/general/read", { id: r1, thread: root })).body).toEqual({ acked: 1 });
    expect((await room(owner.token, "att2", "general")).threads).toBe(0);

    expect((await call(bob.token, "GET", `/v1/chat/att2/channels/general/messages/${r1}/follow`)).body).toEqual({ thread: root, following: true });
    expect((await call(bob.token, "DELETE", `/v1/chat/att2/channels/general/messages/${root}/follow`)).body).toEqual({ thread: root, following: false });
    await post(owner.token, "att2", "channels/general", "great", { thread: root });
    await new Promise((r) => setTimeout(r, 200));
    expect((await room(bob.token, "att2", "general")).threads).toBe(0);
    expect((await poll(bob.token, "@att2/m-bob_inbox")).messages).toHaveLength(0);

    // Following again (explicitly) brings notifications back.
    expect((await call(bob.token, "PUT", `/v1/chat/att2/channels/general/messages/${root}/follow`)).body.following).toBe(true);
    await post(owner.token, "att2", "channels/general", "see you", { thread: root });
    await until(async () => expect((await room(bob.token, "att2", "general")).threads).toBe(1));
  });

  it("applies follow, mute and ignore, @channel, and DMs", async () => {
    const { owner, bob } = await workspace("att3");
    await post(owner.token, "att3", "channels/general", "@channel standup in 5");
    await until(async () => expect((await room(bob.token, "att3", "general")).mentions).toBe(1));
    expect((await poll(bob.token, "@att3/m-bob_inbox")).messages[0]).toMatchObject({ title: "@att3 notified #general", chat: { reason: "channel" } });

    expect((await call(bob.token, "PUT", "/v1/chat/att3/channels/general/level", { level: "loud" })).status).toBe(400);
    expect((await call(bob.token, "PUT", "/v1/chat/att3/channels/general/level", { level: "mute" })).body).toEqual({ level: "mute" });
    await post(owner.token, "att3", "channels/general", "@here lunch");
    await post(owner.token, "att3", "channels/general", "@bob ping");
    await until(async () => expect((await poll(bob.token, "@att3/m-bob_inbox")).messages.map((m) => m.chat?.reason)).toEqual(["channel", "mention"]));
    expect(await room(bob.token, "att3", "general")).toMatchObject({ level: "mute", unread: 3 });

    await call(bob.token, "PUT", "/v1/chat/att3/channels/general/level", { level: "ignore" });
    await post(owner.token, "att3", "channels/general", "@bob again");
    await new Promise((r) => setTimeout(r, 200));
    expect((await poll(bob.token, "@att3/m-bob_inbox")).messages).toHaveLength(2);
    expect(await room(bob.token, "att3", "general")).toMatchObject({ level: "ignore", unread: 0 });

    const dm = await call(owner.token, "POST", "/v1/chat/att3/dms", { members: ["bob"] });
    await post(owner.token, "att3", `dms/${dm.body.id}`, "private word");
    await until(async () => expect((await unreads(bob.token, "att3")).rooms.find((r) => r.dm === dm.body.id)).toMatchObject({ kind: "dm", unread: 1, mentions: 1 }));
    const last = (await poll(bob.token, "@att3/m-bob_inbox")).messages.at(-1)!;
    expect(last).toMatchObject({ title: "@att3 sent you a direct message", priority: 4, click: expect.stringContaining(`/chat/@att3/~${dm.body.id}/`) });
  });
});

describe("chat escalation", () => {
  it("routes a member's inbox to their own SMS, paid by them, and stops it once they read", async () => {
    const { owner, bob } = await workspace("att4");
    const inbox = (await unreads(bob.token, "att4")).inbox;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(BASE)) return SELF.fetch(input, init);
      return new Response(JSON.stringify({ sid: "SM1", num_segments: "1" }), { status: 201 });
    });
    const sms = (await call(bob.token, "POST", "/v1/endpoints", { kind: "sms", address: "+14155550123" })).body;
    await E.DB.prepare("UPDATE endpoints SET verified_at = ? WHERE id = ?").bind(Date.now(), sms.id).run();
    // Bob routes his own inbox (he isn't its owner); nobody else can.
    const sub = await call(bob.token, "POST", "/v1/subscriptions", { topic: inbox, endpoint_id: sms.id, after_s: 60, min_priority: 4 });
    expect(sub.status).toBe(201);
    const ownerSms = (await call(owner.token, "POST", "/v1/endpoints", { kind: "webhook", address: "https://hooks.example.com/o" })).body;
    expect((await call(owner.token, "POST", "/v1/subscriptions", { topic: inbox, endpoint_id: ownerSms.id })).status).toBe(403);

    // A message can be read just before its publish has written the trace.
    const traceOf = (id: string) => until(async () => {
      const t = (await topicStub(E, inbox).getTrace(id, { accountId: owner.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null })) as { ok: true; value: Json | null };
      expect(t.value).not.toBeNull();
      return t as { ok: true; value: Json };
    });

    // paid_escalation is denied by default: the workspace opts in, and only members who accept get SMS.
    expect((await call(owner.token, "PUT", "/v1/chat/att4/policy", { mechanisms: { paid_escalation: "allow" } })).status).toBe(200);
    await post(owner.token, "att4", "channels/general", "@bob before you accepted");
    const n0 = await until(async () => {
      const m = (await poll(bob.token, inbox)).messages.find((x) => x.message === "@bob before you accepted");
      expect(m).toBeDefined();
      return m!;
    });
    const trace0 = await traceOf(n0.id!);
    expect(trace0.value.plan).toEqual([]);
    await call(bob.token, "PUT", "/v1/chat/att4/channels/general/read", { id: n0.chat!.target as string });
    expect((await call(bob.token, "POST", "/v1/chat/att4/policy/consent", { mechanisms: ["paid_escalation"] })).status).toBe(200);

    const bobBefore = await balance(bob.token);
    await post(owner.token, "att4", "channels/general", "@bob prod is down");
    const n = await until(async () => {
      const m = (await poll(bob.token, inbox)).messages.find((x) => x.message === "@bob prod is down");
      expect(m).toBeDefined();
      return m!;
    });
    const trace = await traceOf(n.id!);
    expect(trace.value.plan.map((d: Json) => [d.transport, d.after_s])).toEqual([["sms", 60]]);
    // The SMS reservation is held on bob's account, not the workspace owner's.
    expect(await balance(bob.token)).toBeLessThan(bobBefore);

    // Reading the mention acks it, so the delayed SMS is skipped (and its reservation released).
    await call(bob.token, "PUT", "/v1/chat/att4/channels/general/read", { id: n.chat!.target as string });
    const ref = await reserve(E, bob.account_id, 20_000);
    const job: DeliveryJob = { topic: inbox, owner: bob.account_id, message: n, sub: { id: sub.body.id, transport: "sms", endpoint: sms.id, address: "+14155550123", after_s: 60, payer: bob.account_id }, reservation: { ref, micros: 20_000 }, attempt: 0 };
    expect(await processJob(job, E)).toBe("skipped");

    // An unread one goes out.
    await post(owner.token, "att4", "channels/general", "@bob still down");
    const n2 = await until(async () => {
      const m = (await poll(bob.token, inbox)).messages.find((x) => x.message === "@bob still down");
      expect(m).toBeDefined();
      return m!;
    });
    const ref2 = await reserve(E, bob.account_id, 20_000);
    expect(await processJob({ ...job, message: n2, reservation: { ref: ref2, micros: 20_000 } }, E)).toBe("delivered");
  });
});

describe("chat reminders and scheduled posts", () => {
  it("fires reminders into the inbox, snoozes them, and serves an iCalendar feed", async () => {
    const { owner, bob } = await workspace("att5");
    const msg = await post(owner.token, "att5", "channels/general", "**Quarterly** report due");
    const now = await call(bob.token, "POST", "/v1/chat/att5/me/reminders", { channel: "general", message_id: msg, in_s: 0 });
    expect(now.status).toBe(201);
    expect(now.body).toMatchObject({ text: "Quarterly report due", room: "c_general", message_id: msg, state: "pending" });
    const later = await call(bob.token, "POST", "/v1/chat/att5/me/reminders", { text: "Water the plants, please", at: Math.floor(Date.now() / 1000) + 86400 });
    expect(later.status).toBe(201);
    expect((await call(bob.token, "POST", "/v1/chat/att5/me/reminders", { text: "x", at: 1 })).status).toBe(400);
    expect((await call(bob.token, "POST", "/v1/chat/att5/me/reminders", { text: "x", in_s: 400 * 86400 })).status).toBe(400);

    await runDurableObjectAlarm(E.WORKSPACE.get(E.WORKSPACE.idFromName("att5")));
    const inbox = (await poll(bob.token, "@att5/m-bob_inbox")).messages;
    expect(inbox.at(-1)).toMatchObject({ title: "Reminder", message: "Quarterly report due", priority: 4, click: `${E.BASE_URL}/chat/@att5/general/${msg}`, chat: { reason: "reminder", reminder: now.body.id } });
    const list = (await call(bob.token, "GET", "/v1/chat/att5/me/reminders?all=1")).body.reminders as Json[];
    expect(list.map((r) => [r.id, r.state])).toEqual([[now.body.id, "fired"], [later.body.id, "pending"]]);

    // Snooze: a new time makes a fired reminder pending again.
    const snoozed = await call(bob.token, "PATCH", `/v1/chat/att5/me/reminders/${now.body.id}`, { in_s: 3600 });
    expect(snoozed.body).toMatchObject({ state: "pending", fired_at: null });

    const ics = await SELF.fetch(`${BASE}/v1/chat/att5/me/reminders.ics?auth=${btoa(`Bearer ${bob.token}`).replace(/=+$/, "")}`);
    expect(ics.status).toBe(200);
    expect(ics.headers.get("content-type")).toContain("text/calendar");
    const body = await ics.text();
    expect(body).toContain("BEGIN:VCALENDAR\r\n");
    expect(body.match(/BEGIN:VEVENT/g)).toHaveLength(2);
    expect(body).toContain("SUMMARY:Water the plants\\, please");
    expect(body).toContain(`URL:${E.BASE_URL}/chat/@att5/general/${msg}`);

    expect((await call(bob.token, "DELETE", `/v1/chat/att5/me/reminders/${later.body.id}`)).body).toEqual({ deleted: true });
    expect((await call(owner.token, "DELETE", `/v1/chat/att5/me/reminders/${now.body.id}`)).status).toBe(404);
  });

  it("publishes scheduled posts as their author, and tells them when one fails", async () => {
    const { owner, bob } = await workspace("att6");
    const before = await balance(bob.token);
    const s = await call(bob.token, "POST", "/v1/chat/att6/channels/general/messages", { message: "good morning @att6", delay_s: 0 });
    expect(s.status).toBe(202);
    expect(s.body).toMatchObject({ room: "c_general", state: "pending", message: "good morning @att6" });
    expect(await balance(bob.token)).toBeLessThan(before);
    expect((await call(bob.token, "POST", "/v1/chat/att6/channels/general/messages", { message: "x", delay_s: 60, attachments: [{ name: "a", url: "https://x.test/a" }] })).status).toBe(400);
    const outsider = await bootstrap("att6-eve", 1);
    expect((await call(outsider.token, "POST", "/v1/chat/att6/channels/general/messages", { message: "x", delay_s: 60 })).status).toBe(403);
    // A post to a channel archived by then fails, and its author hears about it.
    await call(owner.token, "POST", "/v1/chat/att6/channels", { name: "temp" });
    await call(bob.token, "POST", "/v1/chat/att6/channels/temp/members", {});
    const doomed = await call(bob.token, "POST", "/v1/chat/att6/channels/temp/messages", { message: "hi temp", delay_s: 3600 });
    expect(doomed.status).toBe(202);
    const canceled = await call(bob.token, "POST", "/v1/chat/att6/channels/general/messages", { message: "never", delay_s: 3600 });
    expect((await call(bob.token, "DELETE", `/v1/chat/att6/me/scheduled/${canceled.body.id}`)).body.state).toBe("canceled");
    expect((await call(owner.token, "PATCH", "/v1/chat/att6/channels/temp", { archived: true })).status).toBe(200);

    const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("att6"));
    await runInDurableObject(stub, (_o, state) => { state.storage.sql.exec("UPDATE scheduled SET at = 0 WHERE id = ?", doomed.body.id); });
    await runDurableObjectAlarm(stub);
    const all = (await call(bob.token, "GET", "/v1/chat/att6/me/scheduled?all=1")).body.scheduled as Json[];
    const sent = all.find((x) => x.id === s.body.id)!;
    expect(sent.state).toBe("sent");
    const hist = (await call(owner.token, "GET", "/v1/chat/att6/channels/general/messages")).body.messages as Json[];
    expect(hist.find((m) => m.id === sent.message_id)).toMatchObject({ message: "good morning @att6", from: { handle: "bob" } });
    expect(all.find((x) => x.id === doomed.body.id)).toMatchObject({ state: "failed", error: expect.any(String) });
    const notice = (await poll(bob.token, "@att6/m-bob_inbox")).messages.find((m) => m.chat?.reason === "scheduled");
    expect(notice).toMatchObject({ title: "Your scheduled message to #temp wasn't sent", priority: 4 });
    // The scheduled post mentioned the owner, who is notified as for any post.
    await until(async () => expect((await room(owner.token, "att6", "general")).mentions).toBe(1));
  });

  it("notifies newly mentioned members on edits, and notifies target authors on reactions", async () => {
    const { owner, bob, code } = await workspace("att7");
    const carol = await bootstrap("att7-carol", 5);
    expect((await call(carol.token, "POST", "/v1/chat/att7/join", { code, handle: "carol" })).status).toBe(201);
    // Prime inboxes so polling works immediately.
    await call(bob.token, "GET", "/v1/chat/att7/me/unreads");
    await call(carol.token, "GET", "/v1/chat/att7/me/unreads");
    await call(owner.token, "GET", "/v1/chat/att7/me/unreads");

    // Owner posts mentioning only @bob.
    const msg = await post(owner.token, "att7", "channels/general", "hi @bob");
    await until(async () => expect((await poll(bob.token, "@att7/m-bob_inbox")).messages.filter((m) => m.chat?.reason === "mention")).toHaveLength(1));
    expect((await poll(carol.token, "@att7/m-carol_inbox")).messages.filter((m) => m.chat?.reason === "mention")).toHaveLength(0);

    // Owner edits the message to also mention @carol: Carol is notified, Bob is NOT double-notified.
    expect((await call(owner.token, "PATCH", `/v1/chat/att7/channels/general/messages/${msg}`, { message: "hi @bob and @carol" })).status).toBe(200);
    await until(async () => expect((await poll(carol.token, "@att7/m-carol_inbox")).messages.filter((m) => m.chat?.reason === "mention")).toHaveLength(1));
    const carolNotif = (await poll(carol.token, "@att7/m-carol_inbox")).messages.find((m) => m.chat?.reason === "mention")!;
    expect(carolNotif).toMatchObject({ title: "@att7 mentioned you in #general", chat: { target: msg, reason: "mention" } });
    expect((await poll(bob.token, "@att7/m-bob_inbox")).messages.filter((m) => m.chat?.reason === "mention")).toHaveLength(1);

    // Bob reacts to Owner's message: Owner receives a reaction notification; Owner's self-reaction does not notify.
    expect((await call(owner.token, "PUT", `/v1/chat/att7/channels/general/messages/${msg}/reactions/${encodeURIComponent(":wave:")}`)).status).toBe(200);
    expect((await call(bob.token, "PUT", `/v1/chat/att7/channels/general/messages/${msg}/reactions/${encodeURIComponent(":tada:")}`)).status).toBe(200);
    await until(async () => expect((await poll(owner.token, "@att7/m-att7_inbox")).messages.filter((m) => m.chat?.reason === "reaction")).toHaveLength(1));
    const reactNotif = (await poll(owner.token, "@att7/m-att7_inbox")).messages.find((m) => m.chat?.reason === "reaction")!;
    expect(reactNotif).toMatchObject({
      title: "@bob reacted :tada: to your message in #general",
      priority: 2,
      chat: { reason: "reaction", target: msg, by: "bob", emoji: ":tada:" },
    });

    // A muted room suppresses reaction notifications.
    expect((await call(owner.token, "PUT", "/v1/chat/att7/channels/general/level", { level: "mute" })).status).toBe(200);
    expect((await call(carol.token, "PUT", `/v1/chat/att7/channels/general/messages/${msg}/reactions/${encodeURIComponent(":fire:")}`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await poll(owner.token, "@att7/m-att7_inbox")).messages.filter((m) => m.chat?.reason === "reaction")).toHaveLength(1);
  });

  it("accepts natural-language reminder times and posts channel reminders gated by reminders_to_channel", async () => {
    const { owner, bob } = await workspace("att8");

    // Natural-language time on REST endpoint.
    const nat = await call(bob.token, "POST", "/v1/chat/att8/me/reminders", { at: "tomorrow at 9am", text: "standup prep" });
    expect(nat.status).toBe(201);
    expect(nat.body).toMatchObject({ target: "inbox", text: "standup prep" });
    expect(nat.body.at).toBeGreaterThan(Math.floor(Date.now() / 1000));

    // /remind command with natural-language time and channel target (#general).
    const cmd = await call(bob.token, "POST", "/v1/chat/att8/channels/general/commands", { text: "/remind #general in 1 hour 30 minutes rotate deploy keys" });
    expect(cmd.status).toBe(200);
    expect(cmd.body.ephemeral).toContain("in #general");
    const list = (await call(bob.token, "GET", "/v1/chat/att8/me/reminders")).body.reminders as Json[];
    const chanRem = list.find((r) => r.text === "rotate deploy keys")!;
    expect(chanRem).toMatchObject({ target: "channel", room: "c_general" });

    // Fire the channel reminder: it posts directly into #general as @bob.
    const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("att8"));
    await runInDurableObject(stub, (_o, state) => { state.storage.sql.exec("UPDATE reminders SET at = 0 WHERE id = ?", chanRem.id); });
    await runDurableObjectAlarm(stub);
    const hist = (await call(owner.token, "GET", "/v1/chat/att8/channels/general/messages")).body.messages as Json[];
    expect(hist.some((m) => m.message === "Reminder: rotate deploy keys" && m.from?.handle === "bob")).toBe(true);

    // Turning off reminders_to_channel blocks new channel reminders (403).
    expect((await call(owner.token, "PUT", "/v1/chat/att8/policy", { mechanisms: { reminders_to_channel: "forbid" } })).status).toBe(200);
    const denied = await call(bob.token, "POST", "/v1/chat/att8/me/reminders", { in_s: 60, channel: "general", target: "channel", text: "blocked" });
    expect(denied.status).toBe(403);
    expect(denied.body.mechanism).toBe("reminders_to_channel");
  });

  it("manages the server-side Later list (save, list, mark done, reopen, delete) (^chat-app-compose)", async () => {
    const { owner, bob } = await workspace("att9");
    const msgId = await post(owner.token, "att9", "channels/general", "Read the Q4 architecture RFC");

    // Save message for later; default text is derived from the message body.
    const saved = await call(bob.token, "POST", "/v1/chat/att9/me/later", { channel: "general", message_id: msgId });
    expect(saved.status, saved.text).toBe(201);
    expect(saved.body).toMatchObject({ room: "c_general", message_id: msgId, text: "Read the Q4 architecture RFC", status: "open" });

    // Only Bob sees his saved items; Owner's list is empty.
    expect((await call(owner.token, "GET", "/v1/chat/att9/me/later")).body.items).toEqual([]);
    expect((await call(bob.token, "GET", "/v1/chat/att9/me/later")).body.items).toHaveLength(1);

    // Mark done: hidden from default list, present with ?all=1.
    const done = await call(bob.token, "PATCH", `/v1/chat/att9/me/later/${saved.body.id}`, { status: "done" });
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("done");
    expect((await call(bob.token, "GET", "/v1/chat/att9/me/later")).body.items).toHaveLength(0);
    expect((await call(bob.token, "GET", "/v1/chat/att9/me/later?all=1")).body.items).toHaveLength(1);

    // Re-saving the same message reopens it idempotently.
    const reopened = await call(bob.token, "POST", "/v1/chat/att9/me/later", { channel: "general", message_id: msgId });
    expect(reopened.body.id).toBe(saved.body.id);
    expect(reopened.body.status).toBe("open");

    // Delete removes it cleanly.
    expect((await call(bob.token, "DELETE", `/v1/chat/att9/me/later/${saved.body.id}`)).body).toEqual({ deleted: true });
    expect((await call(bob.token, "GET", "/v1/chat/att9/me/later?all=1")).body.items).toEqual([]);
  });
});
