// Connection rent is recurring: it counts against the opening DBA credential's monthly budget
// (device-based-auth B11 J5 lease audit), and an exhausted budget closes that credential's streams.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { rentNanos, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { accountStub } from "../src/durable/account.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { bootstrap } from "./helpers.ts";
import type { Env } from "../src/types.ts";

const e = env as unknown as Env;
const HOURS = 100;
const rentMicros = (conns: number) => Math.floor(rentNanos(prices as unknown as PriceTable, "connection_hour", conns * HOURS, "standard") / 1000);
const topicObject = (topic: string) => e.TOPIC.get(e.TOPIC.idFromName(topic));
const bill = (topic: string) => runInDurableObject(topicObject(topic), async (obj) => { await (obj as unknown as { capConnectionRent(ms: number): Promise<void> }).capConnectionRent(HOURS * 3_600_000); });
const live = (topic: string) => runInDurableObject(topicObject(topic), async (obj) => (obj as unknown as { streams: Map<string, unknown> }).streams.size);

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
