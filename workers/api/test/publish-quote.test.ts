// A publish's dry-run price equals what the publish then charges the caller (X-Cost-Micros).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auth, balance, BASE, bootstrap, publish } from "./helpers.ts";

interface Quote { price_microdollars: number; estimate_usd_micros: number; retention_usd_nanos?: number; plan: { cost_micros: number }[] }
const quoteOf = async (topic: string, token: string) => (await (await publish(topic, "hi", auth(token, { "x-dry-run": "1" }))).json()) as Quote;
const charged = async (topic: string, token: string) => {
  const r = await publish(topic, "hi", auth(token));
  expect(r.status).toBe(200);
  return Number(r.headers.get("x-cost-micros"));
};
async function webhook(token: string, topic: string) {
  const ep = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(token), body: JSON.stringify({ kind: "webhook", address: "https://hook.example/q" }) })).json()) as { id: string };
  expect((await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(token), body: JSON.stringify({ topic, endpoint_id: ep.id }) })).status).toBe(201);
}

describe("publish quotes", () => {
  it("equal the owner's charge, with retention quoted apart", async () => {
    const a = await bootstrap("quoteown", 1);
    const first = await quoteOf("@quoteown/x", a.token);
    expect(first.price_microdollars).toBe(await charged("@quoteown/x", a.token));
    await webhook(a.token, "@quoteown/x");
    const q = await quoteOf("@quoteown/x", a.token);
    expect(q.plan).toHaveLength(1);
    expect(q.price_microdollars).toBe(first.price_microdollars + q.plan[0]!.cost_micros);
    expect(q.estimate_usd_micros).toBe(q.price_microdollars);
    expect(q.retention_usd_nanos).toBeGreaterThan(0);
    expect(q.price_microdollars).toBe(await charged("@quoteown/x", a.token));
  });

  it("leave out the deliveries another topic's owner pays for", async () => {
    const owner = await bootstrap("quotehost", 1);
    const guest = await bootstrap("quoteguest", 1);
    expect((await SELF.fetch(`${BASE}/v1/topics/@quotehost/in`, { method: "PUT", headers: auth(owner.token), body: JSON.stringify({ policy: { public_publish: true } }) })).status).toBeLessThan(300);
    await webhook(owner.token, "@quotehost/in");
    const q = await quoteOf("@quotehost/in", guest.token);
    expect(q.plan).toEqual([]);
    expect(q.retention_usd_nanos).toBeUndefined();
    const start = await balance(guest.token);
    expect(await charged("@quotehost/in", guest.token)).toBe(q.price_microdollars);
    expect(start - (await balance(guest.token))).toBe(q.price_microdollars);
  });
});
