// Topic forwarding (ROUTING_PLAN.md §4): `topic` endpoints publish a message, unchanged, to another
// of the owner's topics.
import { env, SELF } from "cloudflare:test";
import { deviceKeyFromSeed, hexDecode, signEnvelope, ulid, verifyEnvelope } from "@subetha/sdk/protocol";
import { describe, expect, it } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";
import { reserve } from "./reserve.ts";

const E = env as unknown as Env;

async function json<T = Record<string, unknown>>(r: Response): Promise<T> {
  return (await r.json()) as T;
}

const post = (token: string, path: string, body: unknown) =>
  SELF.fetch(`${BASE}${path}`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });

async function pollAll(token: string, topic: string): Promise<Record<string, unknown>[]> {
  const text = await (await SELF.fetch(`${BASE}/${topic}/json?poll=1`, { headers: auth(token) })).text();
  return text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

type Trace = { events?: { result: string; error?: string; detail?: Record<string, unknown> }[]; forwarded?: { from: string; depth: number }; cost_micros?: { publish: number } };
const trace = async (token: string, topic: string, id: string) => json<Trace>(await SELF.fetch(`${BASE}/v1/traces/${id}?topic=${topic}`, { headers: auth(token) }));

/**
 * A source topic forwarding to a target topic of the same account, with one message published on
 * the source before the subscription exists (so no real job is queued: the tests build their own).
 */
async function setup(handle: string, message: Record<string, unknown> | string = "order 42") {
  const a = await bootstrap(handle, 5);
  const src = `@${handle}/orders`;
  const dst = `@${handle}/all`;
  await publish(src, "init", auth(a.token));
  await publish(dst, "init", auth(a.token));
  const msg = typeof message === "string"
    ? await json<Record<string, unknown> & { id: string }>(await publish(src, message, auth(a.token)))
    : await json<Record<string, unknown> & { id: string }>(await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify(message) }));
  const epRes = await post(a.token, "/v1/endpoints", { kind: "topic", address: dst });
  expect(epRes.status).toBe(201);
  const ep = await json<{ id: string; verified: boolean }>(epRes);
  const sub = await json<{ id: string }>(await post(a.token, "/v1/subscriptions", { topic: src, endpoint_id: ep.id }));
  const job = async (extra: Partial<DeliveryJob> = {}): Promise<DeliveryJob> => ({
    topic: src, owner: a.account_id, message: msg as DeliveryJob["message"],
    sub: { id: sub.id, transport: "topic", endpoint: ep.id }, reservation: { ref: await reserve(E, a.account_id, 5000), micros: 5000 }, attempt: 0, ...extra,
  });
  return { a, src, dst, msg, ep, sub, job };
}

describe("topic forwarding", () => {
  it("creates topic endpoints only for the account's own existing topics", async () => {
    const a = await bootstrap("fwval", 5);
    const b = await bootstrap("fwvalb", 5);
    await publish("@fwval/src", "init", auth(a.token));
    await publish("@fwval/dst", "init", auth(a.token));
    await publish("@fwvalb/theirs", "init", auth(b.token));
    expect((await post(a.token, "/v1/endpoints", { kind: "topic", address: "@fwvalb/theirs" })).status).toBe(400);
    expect((await post(a.token, "/v1/endpoints", { kind: "topic", address: "@fwval/missing" })).status).toBe(400);
    expect((await post(a.token, "/v1/endpoints", { kind: "topic", address: "not a topic" })).status).toBe(400);
    expect((await post(a.token, "/v1/endpoints", { kind: "topic", address: "@fwval/dst", topics: ["@fwval/dst"] })).status).toBe(400);
    const ok = await post(a.token, "/v1/endpoints", { kind: "topic", address: "@fwval/dst" });
    expect(ok.status).toBe(201);
    const ep = await json<{ id: string; kind: string; address: string; verified: boolean }>(ok);
    expect(ep).toMatchObject({ kind: "topic", address: "@fwval/dst", verified: true });
    // A topic can't forward to itself.
    expect((await post(a.token, "/v1/subscriptions", { topic: "@fwval/dst", endpoint_id: ep.id })).status).toBe(400);
    expect((await post(a.token, "/v1/subscriptions", { topic: "@fwval/src", endpoint_id: ep.id })).status).toBe(201);
  });

  it("publishes the same message to the target, traced on both sides, without a second publish fee", async () => {
    const t = await setup("fwgo");
    expect(await processJob(await t.job(), E)).toBe("delivered");
    const got = (await pollAll(t.a.token, t.dst)).filter((m) => m.id === t.msg.id);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ id: t.msg.id, time: t.msg.time, message: "order 42", topic: t.src });
    expect((await trace(t.a.token, t.src, t.msg.id)).events).toContainEqual(expect.objectContaining({ result: "delivered", detail: { topic: t.dst, depth: 1 } }));
    const dt = await trace(t.a.token, t.dst, t.msg.id);
    expect(dt.forwarded).toEqual({ from: t.src, depth: 1 });
    expect(dt.cost_micros?.publish).toBe(0);
  });

  it("stops at a topic that already has the message (A → B → A) and at depth 4", async () => {
    const t = await setup("fwloop");
    expect(await processJob(await t.job(), E)).toBe("delivered");
    // The same forward again is a duplicate at the target: delivered, nothing stored twice.
    expect(await processJob(await t.job(), E)).toBe("delivered");
    expect((await pollAll(t.a.token, t.dst)).filter((m) => m.id === t.msg.id)).toHaveLength(1);
    // Back from the target to the source, which has the message already.
    const back = await json<{ id: string }>(await post(t.a.token, "/v1/endpoints", { kind: "topic", address: t.src }));
    const backSub = await json<{ id: string }>(await post(t.a.token, "/v1/subscriptions", { topic: t.dst, endpoint_id: back.id }));
    expect(await processJob(await t.job({ topic: t.dst, sub: { id: backSub.id, transport: "topic", endpoint: back.id }, fwd: { depth: 1, route: { mode: "any", maxCost: null, deny: [], allow: null } } }), E)).toBe("delivered");
    expect((await trace(t.a.token, t.dst, t.msg.id)).events).toContainEqual(expect.objectContaining({ result: "delivered", detail: { topic: t.src, depth: 2, duplicate: true } }));
    expect((await pollAll(t.a.token, t.src)).filter((m) => m.id === t.msg.id)).toHaveLength(1);
    // A message that has been forwarded 4 times goes no further.
    expect(await processJob(await t.job({ fwd: { depth: 4, route: { mode: "any", maxCost: null, deny: [], allow: null } } }), E)).toBe("failed");
    expect((await trace(t.a.token, t.src, t.msg.id)).events).toContainEqual(expect.objectContaining({ result: "failed", error: expect.stringContaining("depth limit") }));
  });

  it("keeps a signed message's signature valid", async () => {
    const key = await deviceKeyFromSeed(hexDecode("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"));
    const signed = await signEnvelope({ id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@fwsig/orders", message: "signed order" }, key);
    const t = await setup("fwsig", signed as unknown as Record<string, unknown>);
    expect(await processJob(await t.job(), E)).toBe("delivered");
    const [got] = (await pollAll(t.a.token, t.dst)).filter((m) => m.id === signed.id);
    expect(got).toMatchObject({ sig: signed.sig, sender: key.deviceId, message: "signed order" });
    expect(await verifyEnvelope(got as never)).toBe(true);
  });

  it("passes an encrypted message through unchanged", async () => {
    const sealed = { id: ulid(), time: Math.floor(Date.now() / 1000), topic: "@fwenc/orders", message: "Y2lwaGVy", enc: { alg: "xchacha20poly1305", kid: "k1", nonce: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" } };
    const t = await setup("fwenc", sealed);
    expect(await processJob(await t.job(), E)).toBe("delivered");
    const [got] = (await pollAll(t.a.token, t.dst)).filter((m) => m.id === sealed.id);
    expect(got).toMatchObject({ message: "Y2lwaGVy", enc: sealed.enc, time: sealed.time });
  });

  it("refuses another account's topic at send time", async () => {
    const t = await setup("fwown");
    const b = await bootstrap("fwownb", 5);
    await publish("@fwownb/theirs", "init", auth(b.token));
    // An endpoint row that points elsewhere (as if the target changed hands after it was made).
    const id = `ep_${ulid()}`;
    await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES (?, ?, 'topic', '@fwownb/theirs', '{}', ?, ?)").bind(id, t.a.account_id, Date.now(), Date.now()).run();
    expect(await processJob(await t.job({ sub: { id: t.sub.id, transport: "topic", endpoint: id } }), E)).toBe("failed");
    expect((await pollAll(b.token, "@fwownb/theirs")).filter((m) => m.id === t.msg.id)).toHaveLength(0);
  });

  it("pauses forwards into a deleted topic, and a forward to a missing topic dead-letters", async () => {
    const t = await setup("fwgone");
    await publish("@fwgone/dlq", "init", auth(t.a.token));
    expect((await SELF.fetch(`${BASE}/v1/topics/${t.src}`, { method: "PUT", headers: auth(t.a.token), body: JSON.stringify({ policy: { dead_letter: "@fwgone/dlq" } }) })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/v1/topics/${t.dst}`, { method: "DELETE", headers: auth(t.a.token) })).status).toBe(200);
    const subs = await json<{ subscriptions: { id: string; paused: boolean }[] }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { headers: auth(t.a.token) }));
    expect(subs.subscriptions.find((s) => s.id === t.sub.id)?.paused).toBe(true);
    // A job already queued for the paused subscription is skipped.
    expect(await processJob(await t.job(), E)).toBe("skipped");
    // An active forward to a topic that doesn't exist fails for good and dead-letters.
    const id = `ep_${ulid()}`;
    await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES (?, ?, 'topic', '@fwgone/never', '{}', ?, ?)").bind(id, t.a.account_id, Date.now(), Date.now()).run();
    const sub = await json<{ id: string }>(await post(t.a.token, "/v1/subscriptions", { topic: t.src, endpoint_id: id }));
    expect(await processJob(await t.job({ sub: { id: sub.id, transport: "topic", endpoint: id } }), E)).toBe("failed");
    const dls = (await pollAll(t.a.token, "@fwgone/dlq")).filter((m) => (m.tags as string[] | undefined)?.includes("dead-letter"));
    expect(dls).toHaveLength(1);
    expect(JSON.parse(dls[0]!.message as string)).toMatchObject({ id: t.msg.id, subscription: sub.id, transport: "topic", reason: "failed" });
  });

  it("plans a forward as a deliver_topic step", async () => {
    const t = await setup("fwplan");
    const dry = await json<{ plan: { subscriber: string; transport: string; sku: string; cost_micros: number }[] }>(await publish(t.src, "next", auth(t.a.token, { "X-Dry-Run": "1" })));
    expect(dry.plan).toContainEqual(expect.objectContaining({ subscriber: t.sub.id, transport: "topic", sku: "deliver_topic" }));
    expect(dry.plan.find((d) => d.transport === "topic")!.cost_micros).toBeGreaterThan(0);
  });

  /** src forwards to two topics, each with one webhook; returns the price of a forward and a webhook. */
  async function tree(handle: string) {
    const a = await bootstrap(handle, 5);
    const names = ["src", "left", "right"].map((n) => `@${handle}/${n}`) as [string, string, string];
    for (const n of names) await publish(n, "init", auth(a.token));
    const subscribe = async (topic: string, endpoint: Record<string, unknown>) => {
      const ep = await json<{ id: string }>(await post(a.token, "/v1/endpoints", endpoint));
      expect((await post(a.token, "/v1/subscriptions", { topic, endpoint_id: ep.id })).status).toBe(201);
      return ep.id;
    };
    const dry = (max?: number) => publish(names[0], "x", auth(a.token, { "X-Dry-Run": "1", ...(max === undefined ? {} : { "X-Max-Cost": String(max / 1e6) }) }));
    const eps = [await subscribe(names[0], { kind: "topic", address: names[1] }), await subscribe(names[0], { kind: "topic", address: names[2] })];
    for (const n of names.slice(1)) await subscribe(n, { kind: "webhook", address: `https://hooks.example.com/${handle}` });
    return { a, names, dry, eps, subscribe };
  }
  interface Quote { price_microdollars: number; plan: { cost_micros: number; transport: string }[]; forwards?: { topic: string; depth: number; cost_micros: number; retention_usd_nanos?: number; plan: { transport: string; cost_micros: number }[]; error?: string }[]; forwards_truncated?: boolean }

  it("includes the forwarded-to topics in a dry run, each once", async () => {
    const t = await tree("fwdry");
    // A loop back to the source, and a second way into the same topic, add nothing.
    await t.subscribe(t.names[1], { kind: "topic", address: t.names[0] });
    await t.subscribe(t.names[1], { kind: "topic", address: t.names[2] });
    const q = await json<Quote>(await t.dry());
    expect(q.forwards?.map((f) => [f.topic, f.depth])).toEqual([[t.names[1], 1], [t.names[2], 1]]);
    expect(q.forwards!.map((f) => f.plan.filter((d) => d.transport === "webhook").length)).toEqual([1, 1]);
    expect(q.forwards![0]!.retention_usd_nanos).toBeGreaterThan(0);
    const own = q.plan.reduce((n, d) => n + d.cost_micros, 0);
    const below = q.forwards!.reduce((n, f) => n + f.cost_micros, 0);
    expect(below).toBe(q.forwards!.flatMap((f) => f.plan).reduce((n, d) => n + d.cost_micros, 0));
    expect(q.price_microdollars).toBeGreaterThan(own + below);
    expect(q.forwards_truncated).toBeUndefined();
    // Nothing was published anywhere.
    for (const n of t.names) expect(await pollAll(t.a.token, n)).toHaveLength(1);
  });

  it("names a paused target in a dry run", async () => {
    const t = await tree("fwdrypause");
    expect((await SELF.fetch(`${BASE}/v1/topics/${t.names[1]}`, { method: "PUT", headers: auth(t.a.token), body: JSON.stringify({ policy: { paused: true } }) })).status).toBe(200);
    const q = await json<Quote>(await t.dry());
    expect(q.forwards).toContainEqual(expect.objectContaining({ topic: t.names[1], cost_micros: 0, plan: [], error: "topic_paused" }));
    expect(q.forwards!.find((f) => f.topic === t.names[2])!.plan).toHaveLength(1);
  });

  it("caps the whole chain with the message's max cost", async () => {
    const t = await tree("fwcap");
    const full = await json<Quote>(await t.dry());
    const own = full.plan.reduce((n, d) => n + d.cost_micros, 0);
    const hook = full.forwards![0]!.plan[0]!.cost_micros;
    const steps = (q: Quote) => q.forwards!.flatMap((f) => f.plan).length;
    expect(steps(await json<Quote>(await t.dry(own + 2 * hook)))).toBe(2);
    expect(steps(await json<Quote>(await t.dry(own + 2 * hook - 1)))).toBe(1);

    // The publish itself: room for one webhook, so whichever forward runs second drops its own.
    const max = own + 2 * hook - 1;
    const m = await json<Record<string, unknown> & { id: string }>(await publish(t.names[0], "real", auth(t.a.token, { "X-Max-Cost": String(max / 1e6) })));
    type Chain = { chain?: { max_cost_micros: number; claims: Record<string, number> }; dropped?: { reason: string }[]; plan: { transport: string }[] };
    const tr = (n: string) => trace(t.a.token, n, m.id) as unknown as Promise<Chain>;
    expect((await tr(t.names[0])).chain).toMatchObject({ max_cost_micros: max });
    const route = { mode: "any" as const, maxCost: max, deny: [], allow: null };
    const run = async (i: number) => processJob({
      topic: t.names[0], owner: t.a.account_id, message: m as DeliveryJob["message"], sub: { id: (await subOf(t, t.eps[i]!)), transport: "topic", endpoint: t.eps[i]! },
      reservation: { ref: await reserve(E, t.a.account_id, 5000), micros: 5000 }, attempt: 0, fwd: { depth: 0, route, chain: { topic: t.names[0] } },
    }, E);
    expect(await run(0)).toBe("delivered");
    expect(await run(1)).toBe("delivered");
    const [l, r] = [await tr(t.names[1]), await tr(t.names[2])];
    expect(l.plan.length + r.plan.length).toBe(1);
    expect([...(l.dropped ?? []), ...(r.dropped ?? [])]).toContainEqual(expect.objectContaining({ reason: "max cost" }));
    const claims = Object.values((await tr(t.names[0])).chain!.claims);
    expect(claims.reduce((n, v) => n + v, 0)).toBe(own + hook);
  });

  const subOf = async (t: { a: { token: string } }, endpoint: string) => {
    const r = await json<{ subscriptions: { id: string; endpoint_id: string }[] }>(await SELF.fetch(`${BASE}/v1/subscriptions`, { headers: auth(t.a.token) }));
    return r.subscriptions.find((s) => s.endpoint_id === endpoint)!.id;
  };

  it("drops paid steps when the chain's budget is gone with its trace", async () => {
    const t = await setup("fwnotrace");
    const route = { mode: "any" as const, maxCost: 1_000_000, deny: [], allow: null };
    const ep = await json<{ id: string }>(await post(t.a.token, "/v1/endpoints", { kind: "webhook", address: "https://hooks.example.com/fwnotrace" }));
    await post(t.a.token, "/v1/subscriptions", { topic: t.dst, endpoint_id: ep.id });
    expect(await processJob(await t.job({ fwd: { depth: 0, route, chain: { topic: "@fwnotrace/nothing" } } }), E)).toBe("delivered");
    const dt = (await trace(t.a.token, t.dst, t.msg.id)) as unknown as { plan: unknown[]; dropped: { reason: string }[] };
    expect(dt.plan).toHaveLength(0);
    expect(dt.dropped).toContainEqual(expect.objectContaining({ reason: "max cost" }));
  });
});
