import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import { topicStub } from "../src/durable/topic.ts";
import { deliveryState } from "../src/durable/topic/model.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap, publish } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

/** Outbound provider calls answer with `status`; requests to the relay itself pass through. */
function stubProviders(status: number) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith(BASE)) return realFetch(input, init);
    return new Response("provider says no", { status });
  });
}

async function json<T = Record<string, unknown>>(r: Response): Promise<T> {
  return (await r.json()) as T;
}

const putPolicy = (token: string, topic: string, policy: Record<string, unknown>) =>
  SELF.fetch(`${BASE}/v1/topics/${topic}`, { method: "PUT", headers: auth(token), body: JSON.stringify({ policy }) });

async function pollAll(token: string, topic: string): Promise<Record<string, unknown>[]> {
  const text = await (await SELF.fetch(`${BASE}/${topic}/json?poll=1`, { headers: auth(token) })).text();
  return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** A topic with one webhook subscription, a dead-letter topic, and a published message. */
async function setup(handle: string, policy: Record<string, unknown> = {}) {
  const a = await bootstrap(handle, 5);
  const topic = `@${handle}/orders`;
  const dlq = `@${handle}/dlq`;
  await publish(dlq, "init", auth(a.token));
  await publish(topic, "init", auth(a.token));
  expect((await putPolicy(a.token, topic, { dead_letter: dlq, ...policy })).status).toBe(200);
  // Published before the subscription exists, so no real delivery job is queued; the tests run
  // the consumer on jobs they build themselves.
  const msg = await json<{ id: string }>(await publish(topic, "order 42", auth(a.token)));
  const ep = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: `https://hooks.example.com/${handle}` }) }));
  const sub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic, endpoint_id: ep.id }) }));
  const job = async (extra: Partial<DeliveryJob> = {}): Promise<DeliveryJob> => ({
    topic, owner: a.account_id, message: { topic, id: msg.id, message: "order 42" },
    sub: { id: sub.id, transport: "webhook", endpoint: ep.id }, reservation: { ref: await reserve(E, a.account_id, 5000), micros: 5000 }, attempt: 0, ...extra,
  });
  const deadLetters = async () => (await pollAll(a.token, dlq)).filter((m) => (m.tags as string[] | undefined)?.includes("dead-letter"));
  const trace = async () => json<{ events: { result: string; topic?: string; error?: string }[] }>(await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=${topic}`, { headers: auth(a.token) }));
  return { a, topic, dlq, ep, sub, msg, job, deadLetters, trace };
}

describe("dead-letter topics", () => {
  it("validates the dead_letter policy fields", async () => {
    const a = await bootstrap("dlval", 5);
    const b = await bootstrap("dlvalb", 5);
    await publish("@dlval/src", "init", auth(a.token));
    await publish("@dlval/dlq", "init", auth(a.token));
    await publish("@dlvalb/theirs", "init", auth(b.token));
    const status = async (policy: Record<string, unknown>) => (await putPolicy(a.token, "@dlval/src", policy)).status;
    expect(await status({ dead_letter: "@dlval/src" })).toBe(400);
    expect(await status({ dead_letter: "@dlval/missing" })).toBe(400);
    expect(await status({ dead_letter: "@dlvalb/theirs" })).toBe(400);
    expect(await status({ dead_letter: "not a topic" })).toBe(400);
    expect(await status({ dead_letter: "@dlval/dlq", dead_letter_on: [] })).toBe(400);
    expect(await status({ dead_letter: "@dlval/dlq", dead_letter_on: ["exploded"] })).toBe(400);
    expect(await status({ dead_letter: "@dlval/dlq", dead_letter_per_hour: 0 })).toBe(400);
    expect(await status({ dead_letter: "@dlval/dlq", dead_letter_per_hour: 601 })).toBe(400);
    const ok = await putPolicy(a.token, "@dlval/src", { dead_letter: "@dlval/dlq", dead_letter_on: ["failed", "not_sent"], dead_letter_per_hour: 10 });
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ policy: { dead_letter: "@dlval/dlq", dead_letter_on: ["failed", "not_sent"], dead_letter_per_hour: 10 } });
  });

  it("publishes a thin event when a delivery fails for good, once per job", async () => {
    const t = await setup("dlfail");
    stubProviders(410);
    const job = await t.job();
    expect(await processJob(job, E)).toBe("failed");
    const [dl, ...rest] = await t.deadLetters();
    expect(rest).toHaveLength(0);
    expect(dl).toMatchObject({ title: "Delivery failed: webhook", tags: ["dead-letter", "failed", "webhook"], content_type: "application/json" });
    expect(JSON.parse(dl!.message as string)).toMatchObject({ topic: t.topic, id: t.msg.id, subscription: t.sub.id, endpoint: t.ep.id, transport: "webhook", reason: "failed", attempts: 1, suppressed: 0 });
    expect((await t.trace()).events).toContainEqual(expect.objectContaining({ result: "dead-lettered", topic: t.dlq }));

    // The same job again (a consumer retry) doesn't publish a second dead letter.
    expect(await processJob({ ...job, reservation: { ...job.reservation, ref: job.reservation.ref } }, E)).toBe("failed");
    expect(await t.deadLetters()).toHaveLength(1);
  });

  it("dead-letters a transient failure only after the last attempt", async () => {
    const t = await setup("dlretry");
    stubProviders(503);
    expect(await processJob(await t.job({ attempt: 0 }), E)).toBe("retry");
    expect(await t.deadLetters()).toHaveLength(0);
    expect(await processJob(await t.job({ attempt: 4 }), E)).toBe("failed");
    const dls = await t.deadLetters();
    expect(dls).toHaveLength(1);
    expect(JSON.parse(dls[0]!.message as string)).toMatchObject({ attempts: 5 });
  });

  it("never dead-letters a dead-letter event, and skips reasons the topic didn't choose", async () => {
    const t = await setup("dlloop", { dead_letter_on: ["not_sent"] });
    stubProviders(410);
    expect(await processJob(await t.job(), E)).toBe("failed");
    expect(await t.deadLetters()).toHaveLength(0);
    expect((await putPolicy(t.a.token, t.topic, { dead_letter: t.dlq })).status).toBe(200);
    expect(await processJob(await t.job({ dl: true }), E)).toBe("failed");
    expect(await t.deadLetters()).toHaveLength(0);
  });

  it("caps dead letters per subscription per hour and counts the rest", async () => {
    const t = await setup("dlcap", { dead_letter_per_hour: 2 });
    stubProviders(410);
    for (let i = 0; i < 3; i++) expect(await processJob(await t.job(), E)).toBe("failed");
    expect(await t.deadLetters()).toHaveLength(2);
    expect((await t.trace()).events).toContainEqual(expect.objectContaining({ result: "dead letter suppressed" }));
    // A higher cap lets the next one through, carrying the count it held back.
    expect((await putPolicy(t.a.token, t.topic, { dead_letter: t.dlq, dead_letter_per_hour: 10 })).status).toBe(200);
    expect(await processJob(await t.job(), E)).toBe("failed");
    const dls = await t.deadLetters();
    expect(dls).toHaveLength(3);
    expect(JSON.parse(dls[2]!.message as string)).toMatchObject({ suppressed: 1 });
  });

  it("sends the count held back once the hour ends", async () => {
    const t = await setup("dlhour", { dead_letter_per_hour: 1 });
    stubProviders(410);
    for (let i = 0; i < 3; i++) expect(await processJob(await t.job(), E)).toBe("failed");
    const stub = E.TOPIC.get(E.TOPIC.idFromName(t.topic));
    // Not before the hour is over.
    await runDurableObjectAlarm(stub);
    expect(await t.deadLetters()).toHaveLength(1);
    const lastHour = () => runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE kv SET v = json_set(v, '$.hour', json_extract(v, '$.hour') - 1) WHERE k LIKE 'dead_letter:%'");
    });
    await lastHour();
    await runDurableObjectAlarm(stub);
    const dls = await t.deadLetters();
    expect(dls).toHaveLength(2);
    expect(dls[1]).toMatchObject({ title: "2 more dead letters not sent", tags: ["dead-letter", "suppressed", "webhook"] });
    expect(JSON.parse(dls[1]!.message as string)).toMatchObject({ topic: t.topic, subscription: t.sub.id, reason: "suppressed", suppressed: 2 });
    // Sent once, and the next dead letter doesn't carry it again.
    await runDurableObjectAlarm(stub);
    expect(await processJob(await t.job(), E)).toBe("failed");
    const after = await t.deadLetters();
    expect(after).toHaveLength(3);
    expect(JSON.parse(after[2]!.message as string)).toMatchObject({ reason: "failed", suppressed: 0 });
  });

  it("keeps a count it can't send for the next dead letter", async () => {
    const t = await setup("dlheld", { dead_letter_per_hour: 1 });
    stubProviders(410);
    for (let i = 0; i < 2; i++) expect(await processJob(await t.job(), E)).toBe("failed");
    const pause = (paused: boolean) => putPolicy(t.a.token, t.dlq, { paused });
    await pause(true);
    const stub = E.TOPIC.get(E.TOPIC.idFromName(t.topic));
    await runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE kv SET v = json_set(v, '$.hour', json_extract(v, '$.hour') - 1) WHERE k LIKE 'dead_letter:%'");
    });
    await runDurableObjectAlarm(stub);
    await pause(false);
    expect(await t.deadLetters()).toHaveLength(1);
    expect(await processJob(await t.job(), E)).toBe("failed");
    expect(JSON.parse((await t.deadLetters())[1]!.message as string)).toMatchObject({ reason: "failed", suppressed: 1 });
  });

  it("does nothing without a dead_letter policy", async () => {
    const a = await bootstrap("dlnone", 5);
    await publish("@dlnone/t", "init", auth(a.token));
    const ep = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: "https://hooks.example.com/none" }) }));
    const msg = await json<{ id: string }>(await publish("@dlnone/t", "x", auth(a.token)));
    const sub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: "@dlnone/t", endpoint_id: ep.id }) }));
    stubProviders(410);
    const job: DeliveryJob = { topic: "@dlnone/t", owner: a.account_id, message: { topic: "@dlnone/t", id: msg.id, message: "x" }, sub: { id: sub.id, transport: "webhook", endpoint: ep.id }, reservation: { ref: await reserve(E, a.account_id, 5000), micros: 5000 }, attempt: 0 };
    expect(await processJob(job, E)).toBe("failed");
    const trace = await json<{ events: { result: string }[] }>(await SELF.fetch(`${BASE}/v1/traces/${msg.id}?topic=@dlnone/t`, { headers: auth(a.token) }));
    expect(trace.events.map((e) => e.result)).not.toContain("dead-lettered");
  });
});

describe("POST /v1/redeliver", () => {
  it("queues one new delivery for the owner, charged, and refuses everyone else", async () => {
    const t = await setup("redel");
    const other = await bootstrap("redelother", 5);
    const call = (token: string, body: Record<string, unknown>) => SELF.fetch(`${BASE}/v1/redeliver`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
    expect((await call(t.a.token, { topic: t.topic, id: t.msg.id })).status).toBe(400);
    expect((await call(other.token, { topic: t.topic, id: t.msg.id, subscription: t.sub.id })).status).toBe(403);
    expect((await call(t.a.token, { topic: t.topic, id: "01JD0000000000000000000000", subscription: t.sub.id })).status).toBe(404);
    expect((await call(t.a.token, { topic: t.topic, id: t.msg.id, subscription: "sub_nope" })).status).toBe(404);

    const before = await balance(t.a.token);
    const r = await call(t.a.token, { topic: t.topic, id: t.msg.id, subscription: t.sub.id });
    expect(r.status).toBe(202);
    const body = await json<{ queued: boolean; transport: string; cost_micros: number }>(r);
    expect(body).toMatchObject({ queued: true, transport: "webhook" });
    expect(Number(r.headers.get("x-cost-micros"))).toBe(body.cost_micros);
    expect(await balance(t.a.token)).toBeLessThan(before);
    expect((await t.trace()).events).toContainEqual(expect.objectContaining({ result: "redelivery queued" }));
  });

  it("refuses a subscription the current policy would filter out", async () => {
    const t = await setup("redelf");
    expect((await putPolicy(t.a.token, t.topic, { dead_letter: t.dlq, deny_transports: ["webhook"] })).status).toBe(200);
    const r = await SELF.fetch(`${BASE}/v1/redeliver`, { method: "POST", headers: auth(t.a.token), body: JSON.stringify({ topic: t.topic, id: t.msg.id, subscription: t.sub.id }) });
    expect(r.status).toBe(409);
    expect(((await json<{ message: string }>(r)).message)).toMatch(/denied/);
  });
});

describe("dead-lettering exhausted escalations", () => {
  /** Two escalation steps (60 s and 120 s, so the queue holds the real jobs past the test). */
  async function escalation(handle: string, policy: Record<string, unknown>) {
    const a = await bootstrap(handle, 5);
    const topic = `@${handle}/alarm`;
    const dlq = `@${handle}/dlq`;
    await publish(dlq, "init", auth(a.token));
    await publish(topic, "init", auth(a.token));
    expect((await putPolicy(a.token, topic, { dead_letter: dlq, ...policy })).status).toBe(200);
    const steps: { sub: string; ep: string; after: number }[] = [];
    for (const after of [60, 120]) {
      const ep = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", address: `https://hooks.example.com/${handle}/${after}` }) }));
      const sub = await json<{ id: string }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic, endpoint_id: ep.id, after_s: after }) }));
      steps.push({ sub: sub.id, ep: ep.id, after });
    }
    const msg = await json<{ id: string }>(await publish(topic, "smoke", auth(a.token, { "X-Priority": "5" })));
    const run = async (i: number) => processJob({
      topic, owner: a.account_id, message: { topic, id: msg.id, message: "smoke", priority: 5 },
      sub: { id: steps[i]!.sub, transport: "webhook", endpoint: steps[i]!.ep, after_s: steps[i]!.after },
      reservation: { ref: await reserve(E, a.account_id, 5000), micros: 5000 }, attempt: 0,
    }, E);
    const deadLetters = async () => (await pollAll(a.token, dlq)).filter((m) => (m.tags as string[] | undefined)?.includes("dead-letter"));
    return { a, topic, msg, run, deadLetters };
  }

  it("dead-letters once when every step ran and nobody acked", async () => {
    const t = await escalation("dlunack", { dead_letter_on: ["unacknowledged"] });
    stubProviders(200);
    expect(await t.run(0)).toBe("delivered");
    expect(await t.deadLetters()).toHaveLength(0);
    expect(await t.run(1)).toBe("delivered");
    const [dl, ...rest] = await t.deadLetters();
    expect(rest).toHaveLength(0);
    expect(dl).toMatchObject({ title: "No acknowledgement", tags: ["dead-letter", "unacknowledged"] });
    const body = JSON.parse(dl!.message as string);
    expect(body).toMatchObject({ topic: t.topic, id: t.msg.id, reason: "unacknowledged", steps: 2, delivered: 2, suppressed: 0 });
    expect(body.subscription).toBeUndefined();
    // More trace events for the message don't dead-letter it again.
    await topicStub(E, t.topic).recordDelivery(t.msg.id, { result: "note" });
    expect(await t.deadLetters()).toHaveLength(1);
    const trace = await json<{ delivery: { state: string } }>(await SELF.fetch(`${BASE}/v1/traces/${t.msg.id}?topic=${t.topic}`, { headers: auth(t.a.token) }));
    expect(trace.delivery.state).toBe("unacknowledged");
  });

  it("doesn't dead-letter an escalation acked before its last step", async () => {
    const t = await escalation("dlacked", { dead_letter_on: ["unacknowledged"] });
    stubProviders(200);
    expect(await t.run(0)).toBe("delivered");
    expect((await SELF.fetch(`${BASE}/v1/ack`, { method: "POST", headers: auth(t.a.token), body: JSON.stringify({ topic: t.topic, id: t.msg.id }) })).status).toBe(200);
    expect(await t.run(1)).toBe("skipped");
    expect(await t.deadLetters()).toHaveLength(0);
  });

  it("leaves exhausted escalations alone unless unacknowledged is chosen", async () => {
    const t = await escalation("dlunackoff", {});
    stubProviders(200);
    expect(await t.run(0)).toBe("delivered");
    expect(await t.run(1)).toBe("delivered");
    expect(await t.deadLetters()).toHaveLength(0);
  });

  it("counts only delivery outcomes in the delivery state", () => {
    const plan = [{ subscriber: "s", transport: "webhook" as const, sku: "deliver_webhook", cost_micros: 5, after_s: 0 }];
    const events = [{ sub: "s", result: "failed" }, { sub: "s", result: "dead-lettered" }, { sub: "s", result: "redelivery queued" }];
    expect(deliveryState({ plan, events }, false)).toMatchObject({ state: "undelivered", failed: 1, pending: 0 });
    expect(deliveryState({ plan, events: [...events, { sub: "s", result: "delivered" }] }, false)).toMatchObject({ state: "unacknowledged", delivered: 1 });
  });
});
