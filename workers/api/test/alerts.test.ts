// P2PMFA alert/check integration contract (docs/alerts.md): delivery and acknowledgement states,
// acks only for published messages, replay, stop-sharing races, refused and failed providers,
// exhausted escalation, expiry and no funds.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ulid } from "@subetha/sdk/protocol";
import { processJob } from "../src/delivery/consumer.ts";
import { app } from "../src/app.ts";
import { ackToken, twilioSignature } from "../src/delivery/twilio.ts";
import { deliveryState } from "../src/durable/topic/model.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap, publish } from "./helpers.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());

type Trace = { ack: { via: string } | null; delivery: ReturnType<typeof deliveryState>; plan: { subscriber: string; transport: string; after_s: number }[]; events?: { sub?: string; transport?: string; result: string; error?: string; detail?: Record<string, unknown> }[] };

/** Outside calls answer `provider`; calls to the relay itself go through. */
function stubProviders(provider: (url: string) => Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(BASE)) return SELF.fetch(input, init);
    calls.push(url);
    return provider(url);
  });
  return calls;
}

/**
 * The calls made to one endpoint's address. The fetch stub is global to the isolate, so it also
 * records background requests still finishing from earlier tests (more of them under a loaded
 * full-suite run); counting only this test's own address keeps the assertion about this test.
 */
const callsTo = (calls: string[], address: string) => calls.filter((u) => u.startsWith(address));

const ok = () => new Response(JSON.stringify({ sid: "SM1", num_segments: "1" }), { status: 201 });

async function alertTopic(handle: string, credit = 10) {
  const a = await bootstrap(handle, credit);
  const topic = `@${handle}/alerts`;
  await publish(topic, "init", auth(a.token));
  const mk = async (body: Record<string, unknown>) => (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify(body) })).json()) as { id: string };
  const subscribe = async (endpoint: string, after_s: number) => {
    const r = await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic, endpoint_id: endpoint, after_s }) });
    expect(r.status).toBe(201);
    return ((await r.json()) as { id: string }).id;
  };
  return { a, topic, mk, subscribe };
}

async function trace(token: string, topic: string, id: string): Promise<Trace> {
  const r = await SELF.fetch(`${BASE}/v1/traces/${id}?topic=${encodeURIComponent(topic)}`, { headers: auth(token) });
  expect(r.status).toBe(200);
  return r.json();
}

const ack = (token: string, topic: string, id: string, via = "http") =>
  SELF.fetch(`${BASE}/v1/ack`, { method: "POST", headers: auth(token), body: JSON.stringify({ topic, id, via }) });

/** The job the topic queued for one plan step, rebuilt for the test's own consumer call. */
async function jobFor(t: { a: { account_id: string }; topic: string }, msg: { id: string; expires?: number }, sub: string, transport: DeliveryJob["sub"]["transport"], endpoint: string, after_s: number, micros = 20_000, extra: Partial<DeliveryJob> = {}): Promise<DeliveryJob> {
  return {
    topic: t.topic, owner: t.a.account_id, message: { topic: t.topic, id: msg.id, title: "Alice asks you to call her now", message: "x", priority: 5 },
    sub: { id: sub, transport, endpoint, after_s }, reservation: { ref: await reserve(E, t.a.account_id, micros), micros }, attempt: 0, ...extra,
  };
}

describe("alert delivery states", () => {
  it("a provider receipt is not an acknowledgement: pending → unacknowledged (exhausted) → acknowledged", async () => {
    const t = await alertTopic("alertstate");
    stubProviders(ok);
    const hook = await t.mk({ kind: "webhook", address: "https://hooks.example.com/a" });
    const hook2 = await t.mk({ kind: "webhook", address: "https://hooks.example.com/b" });
    const s1 = await t.subscribe(hook.id, 0);
    const s2 = await t.subscribe(hook2.id, 60);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5", "X-Title": "Alice asks you to call her now" }))).json()) as { id: string };

    let tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "pending", pending: 2, delivered: 0 });

    expect(await processJob(await jobFor(t, msg, s1, "webhook", hook.id, 0), E)).toBe("delivered");
    tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "pending", pending: 1, delivered: 1 });
    expect(tr.ack).toBeNull();

    expect(await processJob(await jobFor(t, msg, s2, "webhook", hook2.id, 60), E)).toBe("delivered");
    tr = await trace(t.a.token, t.topic, msg.id);
    // Every step ran and reached a provider, but nobody acknowledged: the escalation is exhausted.
    expect(tr.delivery).toMatchObject({ state: "unacknowledged", pending: 0, delivered: 2 });
    expect(tr.ack).toBeNull();

    expect((await ack(t.a.token, t.topic, msg.id)).status).toBe(200);
    tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery.state).toBe("acknowledged");
    expect(tr.ack).toMatchObject({ via: "http" });
  });

  it("an acknowledgement stops the remaining steps and releases their reservations", async () => {
    const t = await alertTopic("alertstop");
    const calls = stubProviders(ok);
    const hook = await t.mk({ kind: "webhook", address: "https://hooks.example.com/late" });
    const s = await t.subscribe(hook.id, 120);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }))).json()) as { id: string };
    expect((await ack(t.a.token, t.topic, msg.id, "browser")).status).toBe(200);
    const job = await jobFor(t, msg, s, "webhook", hook.id, 120);
    const before = await balance(t.a.token);
    expect(await processJob(job, E)).toBe("skipped");
    expect(callsTo(calls, "https://hooks.example.com/late")).toEqual([]);
    expect(await balance(t.a.token)).toBe(before + job.reservation.micros);
    const tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "acknowledged", skipped: 1 });
  });
});

describe("acknowledgements", () => {
  it("accept only published messages, and a replayed ack changes nothing", async () => {
    const t = await alertTopic("alertack");
    // An id that was never published can't be acked in advance (that would silence a later alert).
    const early = ulid();
    expect((await ack(t.a.token, t.topic, early)).status).toBe(404);
    const msg = (await (await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(t.a.token, { "content-type": "application/json" }), body: JSON.stringify({ topic: t.topic, id: early, message: "call me" }) })).json()) as { id: string };
    expect(msg.id).toBe(early);
    const id = msg.id;
    expect((await ack(t.a.token, t.topic, id, "browser")).status).toBe(200);
    // Replays (the same ack again, over another transport) keep the first acknowledgement.
    expect((await ack(t.a.token, t.topic, id, "sms")).status).toBe(200);
    expect((await trace(t.a.token, t.topic, id)).ack).toMatchObject({ via: "browser" });
    // An ack for one topic's message does not reach another topic.
    await publish(`@alertack/other`, "init", auth(t.a.token));
    expect((await ack(t.a.token, "@alertack/other", id)).status).toBe(404);
  });

  it("a voice keypress for an unknown or expired alert is not reported as acknowledged", async () => {
    const t = await alertTopic("alertvoice");
    const call = async (id: string) => {
      const path = `/v1/hooks/twilio/voice-ack?topic=${encodeURIComponent(t.topic)}&id=${id}&t=${await ackToken(E.TWILIO_AUTH_TOKEN!, t.topic, id)}`;
      const params = { Digits: "1" };
      const signature = await twilioSignature(E.TWILIO_AUTH_TOKEN!, `${E.BASE_URL}${path}`, params);
      return (await SELF.fetch(`${BASE}${path}`, { method: "POST", headers: { "x-twilio-signature": signature }, body: new URLSearchParams(params) })).text();
    };
    expect(await call(ulid())).toContain("This alert has expired");
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token))).json()) as { id: string };
    expect(await call(msg.id)).toContain("Acknowledged");
    expect((await trace(t.a.token, t.topic, msg.id)).ack).toMatchObject({ via: "voice" });
  });
});

describe("stop sharing", () => {
  it("removing a subscription stops its queued steps and future fan-out to that person", async () => {
    const t = await alertTopic("alertshare");
    const calls = stubProviders(ok);
    const hook = await t.mk({ kind: "webhook", address: "https://hooks.example.com/helper" });
    const s = await t.subscribe(hook.id, 30);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }))).json()) as { id: string };
    const job = await jobFor(t, msg, s, "webhook", hook.id, 30);

    // The person stops sharing while the step is still queued.
    expect((await SELF.fetch(`${BASE}/v1/subscriptions/${s}`, { method: "DELETE", headers: auth(t.a.token) })).status).toBe(200);
    const before = await balance(t.a.token);
    expect(await processJob(job, E)).toBe("skipped");
    expect(callsTo(calls, "https://hooks.example.com/helper")).toEqual([]);
    expect(await balance(t.a.token)).toBe(before + job.reservation.micros);
    const tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.events?.at(-1)).toMatchObject({ sub: s, result: "skipped: subscription deleted" });
    expect(tr.delivery).toMatchObject({ state: "undelivered", skipped: 1 });

    // Later alerts plan nothing for them.
    const next = (await (await publish(t.topic, "again", auth(t.a.token, { "X-Priority": "5", "X-Dry-Run": "1" }))).json()) as { plan: { subscriber: string }[] };
    expect(next.plan.map((d) => d.subscriber)).not.toContain(s);
  });
});

describe("refused and failed providers", () => {
  it("an SMS the provider refuses is recorded as failed, never as sent", async () => {
    const t = await alertTopic("alertsms");
    let refuse = false;
    stubProviders(() => (refuse ? new Response(JSON.stringify({ code: 21610, message: "unsubscribed recipient" }), { status: 400 }) : ok()));
    const sms = await t.mk({ kind: "sms", address: "+14155550100" });
    refuse = true;
    await E.DB.prepare("UPDATE endpoints SET verified_at = ? WHERE id = ?").bind(Date.now(), sms.id).run();
    const s = await t.subscribe(sms.id, 0);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }))).json()) as { id: string };
    const job = await jobFor(t, msg, s, "sms", sms.id, 0);
    const before = await balance(t.a.token);
    expect(await processJob(job, E)).toBe("failed");
    expect(await balance(t.a.token)).toBe(before + job.reservation.micros);
    const tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.events?.filter((e) => e.sub === s).map((e) => e.result)).toEqual(["failed"]);
    expect(tr.delivery).toMatchObject({ state: "undelivered", failed: 1, delivered: 0 });
  });

  it("a push service failure leaves the alert undelivered; the next step still runs", async () => {
    const t = await alertTopic("alertpush");
    let pushGone = true;
    stubProviders((url) => (url.includes("hooks.example.com/push") && pushGone ? new Response("gone", { status: 410 }) : ok()));
    const push = await t.mk({ kind: "webhook", address: "https://hooks.example.com/push" });
    const next = await t.mk({ kind: "webhook", address: "https://hooks.example.com/next" });
    const s1 = await t.subscribe(push.id, 0);
    const s2 = await t.subscribe(next.id, 60);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }))).json()) as { id: string };
    expect(await processJob(await jobFor(t, msg, s1, "webhook", push.id, 0), E)).toBe("failed");
    let tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "pending", failed: 1, pending: 1 });
    pushGone = false;
    expect(await processJob(await jobFor(t, msg, s2, "webhook", next.id, 60), E)).toBe("delivered");
    tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "unacknowledged", failed: 1, delivered: 1 });
  });
});

describe("expiry and funds", () => {
  it("no escalation step runs after the publisher's expiry", async () => {
    const t = await alertTopic("alertexp");
    const calls = stubProviders(ok);
    const hook = await t.mk({ kind: "webhook", address: "https://hooks.example.com/exp" });
    const s = await t.subscribe(hook.id, 60);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5", "X-Expires": String(Math.floor(Date.now() / 1000) + 120) }))).json()) as { id: string; expires: number };
    expect(msg.expires).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 120);
    const job = await jobFor(t, msg, s, "webhook", hook.id, 60, 20_000, { expires_ms: Date.now() - 1 });
    const before = await balance(t.a.token);
    expect(await processJob(job, E)).toBe("skipped");
    expect(callsTo(calls, "https://hooks.example.com/exp")).toEqual([]);
    expect(await balance(t.a.token)).toBe(before + job.reservation.micros);
    expect((await trace(t.a.token, t.topic, msg.id)).events?.at(-1)).toMatchObject({ result: "skipped: message expired" });
  });

  it("a short retention still keeps the alert ackable until its last step has run", async () => {
    const t = await alertTopic("alertretain");
    stubProviders(ok);
    expect((await SELF.fetch(`${BASE}/v1/topics/${t.topic}`, { method: "PUT", headers: auth(t.a.token), body: JSON.stringify({ policy: { retention_s: 0 } }) })).ok).toBe(true);
    const hook = await t.mk({ kind: "webhook", address: "https://hooks.example.com/retain" });
    await t.subscribe(hook.id, 300);
    const msg = (await (await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }))).json()) as { id: string };
    const row = await (await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`, { headers: auth(t.a.token) })).json() as Trace;
    expect(row.delivery.state).toBe("pending");
    expect((await ack(t.a.token, t.topic, msg.id)).status).toBe(200);
  });

  it("without funds the step is not sent and the alert is never shown as delivered", async () => {
    const t = await alertTopic("alertfunds", 1);
    stubProviders(ok);
    const sms = await t.mk({ kind: "sms", address: "+14155550101" });
    await E.DB.prepare("UPDATE endpoints SET verified_at = ? WHERE id = ?").bind(Date.now(), sms.id).run();
    await t.subscribe(sms.id, 60);
    // Hold all but a little of the balance, enough for the publish but not for the SMS step.
    const left = await balance(t.a.token);
    await reserve(E, t.a.account_id, left - 2_000);
    const r = await publish(t.topic, "call me", auth(t.a.token, { "X-Priority": "5" }));
    // The publish itself is paid; the escalation step's reservation is refused and recorded.
    expect(r.status).toBe(200);
    const msg = (await r.json()) as { id: string };
    const tr = await trace(t.a.token, t.topic, msg.id);
    expect(tr.delivery).toMatchObject({ state: "undelivered", not_sent: 1, delivered: 0 });
  });
});

describe("deliveryState", () => {
  it("counts live connections as delivered and unknown results as pending", () => {
    const plan = [
      { subscriber: "c1", transport: "ws" as const, sku: null, cost_micros: 1, after_s: 0 },
      { subscriber: "sub_a", transport: "webpush" as const, sku: null, cost_micros: 1, after_s: 0 },
      { subscriber: "sub_b", transport: "sms" as const, sku: null, cost_micros: 1, after_s: 60 },
    ];
    expect(deliveryState({ plan, events: [{ sub: "sub_a", result: "retrying" }] }, false)).toMatchObject({ state: "pending", delivered: 1, pending: 2 });
    expect(deliveryState({ plan, events: [{ sub: "sub_a", result: "failed" }, { sub: "sub_b", result: "skipped: acked" }] }, true)).toMatchObject({ state: "acknowledged" });
    expect(deliveryState({ plan: plan.slice(1), events: [{ sub: "sub_a", result: "failed" }, { sub: "sub_b", result: "not sent" }] }, false)).toMatchObject({ state: "undelivered", failed: 1, not_sent: 1 });
  });
});

describe("telephony availability", () => {
  it("/v1/config says which Twilio transports can send at all", async () => {
    const r = (await (await SELF.fetch(`${BASE}/v1/config`)).json()) as { telephony: Record<string, boolean> };
    // The test environment configures Twilio with an SMS number and a WhatsApp sender; guarded voice is off by default.
    expect(r.telephony).toEqual({ sms: true, voice: true, whatsapp: true, guarded_voice: false });
  });
});

describe("online decisions (^online-ready)", () => {
  it("/v1/config says whether the relay can ask devicebasedauth.org, and nothing about the key", async () => {
    const ask = async (key?: string) => (await app.request(`${BASE}/v1/config`, {}, { ...env, DBA_API_KEY: key } as never)).text();
    expect(JSON.parse(await ask())).toMatchObject({ devicebasedauth: { online_decisions: false } });
    const on = await ask("dbak_secret_value");
    expect(JSON.parse(on)).toMatchObject({ devicebasedauth: { online_decisions: true } });
    expect(on).not.toContain("dbak_");
  });
});

describe("subscribe trace access (^device-traces)", () => {
  it("allows subscribe tokens and DBA devices on their own topic, hiding endpoint addresses from non-admins", async () => {
    const t = await alertTopic("trsub");
    const fwdTopic = "@trsub/secret-dest";
    await publish(fwdTopic, "init", auth(t.a.token));
    const hookUrl = "https://hooks.example.com/private-alert-hook";
    const hook = await t.mk({ kind: "webhook", address: hookUrl });
    const fwd = await t.mk({ kind: "topic", address: fwdTopic });
    const sHook = await t.subscribe(hook.id, 0);
    const sFwd = await t.subscribe(fwd.id, 0);
    // Allow public_read to prove another account still cannot read traces.
    expect((await SELF.fetch(`${BASE}/v1/topics/${t.topic}`, { method: "PUT", headers: auth(t.a.token), body: JSON.stringify({ policy: { public_read: true } }) })).status).toBe(200);

    stubProviders(() => new Response(`rejected webhook ${hookUrl} for +14155550199 alice@example.com`, { status: 400 }));
    const msg = (await (await publish(t.topic, "alert", auth(t.a.token, { "X-Priority": "5", "X-Max-Cost": "50000" }))).json()) as { id: string };
    // Failed webhook (400 body echoes URL, phone, email) + successful topic forward (detail.topic = ep.address).
    expect(await processJob(await jobFor(t, msg, sHook, "webhook", hook.id, 0), E)).toBe("failed");
    expect(await processJob(await jobFor(t, msg, sFwd, "topic", fwd.id, 0), E)).toBe("delivered");
    // Also record a webpush delivery with a push-service location URL and a failed topic forward.
    const stub = E.TOPIC.get(E.TOPIC.idFromName(t.topic));
    await stub.recordDelivery(msg.id, { sub: "sub_wp", transport: "webpush", result: "delivered", detail: { status: 201, location: "https://push.example.com/secret-loc" } });
    await stub.recordDelivery(msg.id, { sub: "sub_fwd_fail", transport: "topic", result: "failed", error: `${fwdTopic}: topic_paused` });
    expect((await ack(t.a.token, t.topic, msg.id, "http")).status).toBe(200);

    // Admin sees the full unredacted trace.
    const adminRes = await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`, { headers: auth(t.a.token) });
    expect(adminRes.status).toBe(200);
    const adminText = await adminRes.text();
    expect(adminText).toContain(hookUrl);
    expect(adminText).toContain(fwdTopic);
    expect(adminText).toContain("https://push.example.com/secret-loc");

    // DBA device with subetha:subscribe on this topic sees delivery/ack/events, without endpoint addresses.
    const dbaAcct = await linkDba(t.a.account_id);
    const devSub = await dbaDevice(dbaAcct, { grants: [{ actions: ["subetha:subscribe"], resources: [t.topic] }] });
    const devRes = await dbaFetch(devSub, `/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`);
    expect(devRes.status).toBe(200);
    const devText = await devRes.text();
    const devTrace = JSON.parse(devText) as Trace;
    expect(devTrace.ack).toMatchObject({ via: "http" });
    expect(devTrace.delivery).toMatchObject({ state: "acknowledged", delivered: 1, failed: 1 });
    expect(devText).not.toContain(hookUrl);
    expect(devText).not.toContain("+14155550199");
    expect(devText).not.toContain("alice@example.com");
    expect(devText).not.toContain(fwdTopic);
    expect(devText).not.toContain("https://push.example.com/secret-loc");
    expect(devTrace.events?.find((e) => e.transport === "webhook" && e.result === "failed")?.error).toBe("HTTP 400");
    expect(devTrace.events?.find((e) => e.transport === "webpush")?.detail).toEqual({ status: 201 });
    expect(devTrace.events?.find((e) => e.transport === "topic" && e.result === "delivered")?.detail).toEqual({ depth: 1 });
    expect(devTrace.events?.find((e) => e.transport === "topic" && e.result === "failed")?.error).toBe("[redacted]: topic_paused");

    // Subscribe-scoped API token gets the same redacted trace.
    const subTok = (await (await SELF.fetch(`${BASE}/v1/tokens`, {
      method: "POST", headers: auth(t.a.token), body: JSON.stringify({ scopes: [`subscribe:${t.topic}`] }),
    })).json()) as { token: string };
    const tokRes = await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`, { headers: auth(subTok.token) });
    expect(tokRes.status).toBe(200);
    const tokText = await tokRes.text();
    expect(tokText).not.toContain(hookUrl);
    expect(tokText).not.toContain(fwdTopic);
    expect(tokText).not.toContain("https://push.example.com/secret-loc");

    // Refusals: publish-only, wrong topic, another account, and anonymous.
    const devPubOnly = await dbaDevice(dbaAcct, { grants: [{ actions: ["subetha:publish"], resources: [t.topic] }] });
    expect((await dbaFetch(devPubOnly, `/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`)).status).toBe(403);
    const devOtherTopic = await dbaDevice(dbaAcct, { grants: [{ actions: ["subetha:subscribe"], resources: ["@trsub/other"] }] });
    expect((await dbaFetch(devOtherTopic, `/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`)).status).toBe(403);
    const pubTok = (await (await SELF.fetch(`${BASE}/v1/tokens`, {
      method: "POST", headers: auth(t.a.token), body: JSON.stringify({ scopes: [`publish:${t.topic}`] }),
    })).json()) as { token: string };
    expect((await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`, { headers: auth(pubTok.token) })).status).toBe(403);
    const otherAcct = await bootstrap("trother", 1);
    expect((await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`, { headers: auth(otherAcct.token) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${encodeURIComponent(t.topic)}`)).status).toBe(401);
  });
});
