import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { actionPriceMicros, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { refreshVolumeTiers } from "../src/cron.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";
import { testTally } from "./fake-tally.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;

describe("rolling 12-month volume discount tiers", () => {
  it("propagates tier upgrades to existing and auto-created topics, and downgrades when tally's 12-month top-ups fall (T13)", async () => {
    const a = await bootstrap("tieracct", 10);
    // Create an existing topic while on standard tier.
    expect((await SELF.fetch(`${BASE}/v1/topics/@tieracct/existing`, {
      method: "PUT",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ policy: {} }),
    })).status).toBe(201);

    const stdPub = actionPriceMicros(PRICES, "publish", "standard");
    const bulkPub = actionPriceMicros(PRICES, "publish", "bulk");
    const stdLxmf = actionPriceMicros(PRICES, "deliver_lxmf", "standard");
    const bulkLxmf = actionPriceMicros(PRICES, "deliver_lxmf", "bulk");
    expect(bulkLxmf).toBeLessThan(stdLxmf);

    // Subscribe an lxmf endpoint so delivery tier pricing difference is clearly visible.
    const epRes = await SELF.fetch(`${BASE}/v1/endpoints`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ kind: "lxmf", address: "ab".repeat(16) }),
    });
    const ep = (await epRes.json()) as { id: string };
    await SELF.fetch(`${BASE}/v1/subscriptions`, {
      method: "POST",
      headers: auth(a.token, { "content-type": "application/json" }),
      body: JSON.stringify({ topic: "@tieracct/existing", endpoint_id: ep.id }),
    });

    // Dry-run before top-up uses standard tier.
    const dryStd = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryStd.plan[0]!.cost_micros).toBe(stdLxmf);

    // tally reports $500 of top-ups in 12 months -> `bulk` tier.
    const payer = `local_${a.account_id}`;
    testTally.setTopups(payer, 500_000_000);

    const acct1 = (await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string };
    expect(acct1.tier).toBe("bulk");

    // Existing topic now plans deliveries at `bulk` tier!
    const dryBulk = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryBulk.plan[0]!.cost_micros).toBe(bulkLxmf);

    // Auto-created topic on publish also inherits `bulk` tier immediately.
    const autoPub = await publish("@tieracct/autocreated", "hello", auth(a.token));
    expect(autoPub.status).toBe(200);
    expect(Number(autoPub.headers.get("x-cost-micros"))).toBe(bulkPub);
    expect(bulkPub).toBeLessThanOrEqual(stdPub);

    // A refund leaves $400 within the year: the nightly refresh moves every topic back to standard.
    testTally.setTopups(payer, 400_000_000);
    await refreshVolumeTiers(E, Date.now());
    const dryNightly = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryNightly.plan[0]!.cost_micros).toBe(stdLxmf);

    const acct2 = (await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string };
    expect(acct2.tier).toBe("standard");
    const dryAfterRefund = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryAfterRefund.plan[0]!.cost_micros).toBe(stdLxmf);

    // More top-ups -> back to `bulk` the next time the account is read.
    testTally.setTopups(payer, 600_000_000);
    expect(((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string }).tier).toBe("bulk");

    // A transient outage keeps the cached tier, but a successful omitted total revokes it.
    testTally.down = true;
    expect(((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string }).tier).toBe("bulk");
    testTally.down = false;
    testTally.setHold(payer, 0);
    await refreshVolumeTiers(E, Date.now());
    const cleared = await E.DB.prepare("SELECT topups_12mo_micros FROM accounts WHERE id = ?").bind(a.account_id).first<{ topups_12mo_micros: number }>();
    expect(cleared?.topups_12mo_micros).toBe(0);
    const dryRevoked = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryRevoked.plan[0]!.cost_micros).toBe(stdLxmf);
    testTally.fund(payer, 10_000_000);
    expect(((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string }).tier).toBe("bulk");

    // A year on, tally's rolling sum drops them; the daily cron downgrades back to `standard`.
    testTally.setTopups(payer, 0);
    await refreshVolumeTiers(E, Date.now() + 366 * 86_400_000);
    expect(((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token) })).json()) as { tier: string }).tier).toBe("standard");
    const dryExpired = (await (await publish("@tieracct/existing", "hi", auth(a.token, { "x-dry-run": "1" }))).json()) as { plan: { cost_micros: number }[] };
    expect(dryExpired.plan[0]!.cost_micros).toBe(stdLxmf);
  });
});
