// Connection rent is recurring: it counts against the opening DBA credential's monthly budget
// (device-based-auth B11 J5 lease audit), and an exhausted budget closes that credential's streams.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { accountStub } from "../src/durable/account.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { auth, balance, BASE, bootstrap, price, publish } from "./helpers.ts";
import { testTally } from "./fake-tally.ts";
import { frame, streamTopics } from "../src/stream.ts";
import type { Env } from "../src/types.ts";

const e = env as unknown as Env;
const HOURS = 100;
const rentMicros = (conns: number) => Math.floor(rentNanos(prices as unknown as PriceTable, "connection_hour", conns * HOURS, "standard") / 1000);
const topicObject = (topic: string) => e.TOPIC.get(e.TOPIC.idFromName(topic));
/** Backdates the topic's open connections by `ms` and runs its alarm, as when that time has passed. */
const age = (topic: string, ms: number) => runInDurableObject(topicObject(topic), async (_o, st) => {
  for (const ws of st.getWebSockets()) { const a = ws.deserializeAttachment() as { since: number }; ws.serializeAttachment({ ...a, since: a.since - ms }); }
});
const bill = async (topic: string, ms = HOURS * 3_600_000) => { await age(topic, ms); await runDurableObjectAlarm(topicObject(topic)); };
const live = async (topic: string) => (await topicObject(topic).subscriberCounts()).live;
const alarmIn = (topic: string) => runInDurableObject(topicObject(topic), async (_o, st) => ((await st.storage.getAlarm()) ?? Infinity) - Date.now());
const open = async (token: string, topic: string, format = "json") => { const r = await SELF.fetch(`${BASE}/${topic}/${format}`, { headers: auth(token) }); expect(r.status).toBe(200); return r; };
const kinds = async (id: string) => (await accountStub(e, id).entries(0, 1000)).map((x) => x.ref.split(":")[0]).filter((k) => k !== "topup" && k !== "pub");
const HOUR = 3_600_000;

describe("connection rent per credential (B11 J5)", () => {
  it("counts a DBA device's open streams against its credential/month spend", async () => {
    const a = await bootstrap("connrent", 1); const acct = await linkDba(a.account_id);
    const device = await dbaDevice(acct);
    expect((await dbaFetch(device, "/@connrent/feed", { method: "POST", body: "hi" })).status).toBe(200);
    const stream = await dbaFetch(device, "/@connrent/feed/json");
    expect(stream.status).toBe(200);
    const spent = async () => (await accountStub(e, a.account_id).summary([device.credentialId])).credentials[device.credentialId]!;
    const before = await spent();
    await bill("@connrent/feed");
    expect((await spent()) - before).toBe(rentMicros(1));
    expect(await live("@connrent/feed")).toBe(1);
    await stream.body?.cancel();
  });

  it("closes a credential's streams once its approved monthly budget cannot cover them", async () => {
    const a = await bootstrap("connrentcap", 1); const acct = await linkDba(a.account_id);
    const device = await dbaDevice(acct, { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], limits: { spend_usd_per_month: 0.0001 } }] });
    expect((await dbaFetch(device, "/@connrentcap/feed", { method: "POST", body: "hi" })).status).toBe(200);
    const stream = await dbaFetch(device, "/@connrentcap/feed/json");
    expect(stream.status).toBe(200);
    expect(rentMicros(1)).toBeGreaterThan(100);
    await bill("@connrentcap/feed");
    expect(await live("@connrentcap/feed")).toBe(0);
    await stream.body?.cancel().catch(() => {});
  });
});

describe("connection rent per topic", () => {
  it("bills ten connection-hours at a time, from one charge and no lease", async () => {
    const a = await bootstrap("rentbatch", 1), t = "@rentbatch/x";
    await publish(t, "hi", auth(a.token));
    const s = await open(a.token, t);
    const start = await balance(a.token);
    expect(await kinds(a.account_id)).toEqual(["live"]); // opening it is one charge too
    await runDurableObjectAlarm(topicObject(t)); // the publish's own, a minute after it
    expect(await alarmIn(t)).toBeGreaterThan(9.9 * HOUR);
    await bill(t, 9 * HOUR);
    expect(await balance(a.token)).toBe(start);
    expect(await alarmIn(t)).toBeLessThanOrEqual(1.01 * HOUR);
    await bill(t, 1.01 * HOUR);
    expect(start - (await balance(a.token))).toBe(30);
    expect(await kinds(a.account_id)).toEqual(["live", "live"]);
    expect(await alarmIn(t)).toBeGreaterThan(9.9 * HOUR);
    await s.body!.cancel();
  });

  it("bills each connection only for its own time, sooner when more are open", async () => {
    const a = await bootstrap("rentmany", 1), t = "@rentmany/x";
    await publish(t, "hi", auth(a.token));
    const first = await open(a.token, t);
    await age(t, 8 * HOUR);
    const rest = await Promise.all([1, 2, 3].map(() => open(a.token, t, "sse")));
    const start = await balance(a.token);
    expect(await alarmIn(t)).toBeLessThanOrEqual(1.1 * HOUR);
    await bill(t, 0.6 * HOUR); // 8.6 hours and three of 0.6
    expect(start - (await balance(a.token))).toBe(31);
    for (const r of [first, ...rest]) await r.body!.cancel();
  });

  it("collects what a connection owes after it closes, with the owner's next spend", async () => {
    const a = await bootstrap("rentclose", 1), t = "@rentclose/x";
    await publish(t, "hi", auth(a.token));
    const s = await open(a.token, t);
    await age(t, 4 * HOUR);
    const start = await balance(a.token);
    await s.body!.cancel();
    await vi.waitFor(async () => expect(await live(t)).toBe(0));
    await vi.waitFor(async () => expect(await runInDurableObject(topicObject(t), (o) => (o as unknown as { nanoDebt: number }).nanoDebt)).toBeGreaterThanOrEqual(12_000));
    expect(await balance(a.token)).toBe(start);
    const again = await open(a.token, t);
    expect(start - (await balance(a.token))).toBe(12 + price("api_request"));
    await again.body!.cancel();
  });

  it("ends the streams of an owner who can't pay", async () => {
    const a = await bootstrap("rentbroke", 1), t = "@rentbroke/x";
    await publish(t, "hi", auth(a.token));
    const s = await open(a.token, t);
    testTally.setHold(`local_${a.account_id}`, 0);
    await accountStub(e, a.account_id).charge(await balance(a.token), "pub:all", null, {} as never);
    await bill(t);
    const text = await new Response(s.body).text(); // resolves: the stream ended
    expect(text).toContain('"event":"open"');
    await vi.waitFor(async () => expect(await live(t)).toBe(0));
  });
});

describe("HTTP streams held by the Worker", () => {
  it("leaves the topic free to hibernate: sockets only, no stream or timer of its own", async () => {
    const a = await bootstrap("holdws", 1), t = "@holdws/x";
    await publish(t, "hi", auth(a.token));
    const s = await open(a.token, t, "sse");
    expect(await runInDurableObject(topicObject(t), (_o, st) => st.getWebSockets().length)).toBe(1);
    await s.body!.cancel();
    await vi.waitFor(async () => expect(await live(t)).toBe(0));
  });

  it("merges several topics, writes each format, and sends keepalives per topic", async () => {
    const pairs = ["@k/a", "@k/b"].map((topic) => { const p = new WebSocketPair(); p[1].accept(); return { topic, socket: p[0], server: p[1] }; });
    const r = streamTopics("raw", pairs, (topic) => ({ topic, event: "keepalive" }) as never, 20);
    pairs[0]!.server.send(JSON.stringify({ event: "open", topic: "@k/a" }));
    pairs[0]!.server.send(JSON.stringify({ event: "message", message: "one\ntwo" }));
    pairs[1]!.server.send(JSON.stringify({ event: "message", message: "three" }));
    await new Promise((res) => setTimeout(res, 50));
    pairs[0]!.server.close(1000); pairs[1]!.server.close(1000);
    const text = await r.text();
    expect(text.split("\n").filter(Boolean).sort()).toEqual(["one two", "three"]);
    expect(text.split("\n").filter((l) => l === "").length).toBeGreaterThanOrEqual(3);
    expect(frame("sse", { event: "keepalive", id: "K", topic: "t" } as never)).toBe('event: keepalive\nid: K\ndata: {"event":"keepalive","id":"K","topic":"t"}\n\n');
  });
});
