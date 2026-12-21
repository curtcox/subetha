// The vendored tally client (src/vendor/tally, client-v0.1.1) double-counts a settlement in its
// allowance view: flush() sends settlements without the account's lock, so a refresh() that lands
// while one is in flight applies tally's already-reduced hold and still subtracts `inflight`.
// No money moves twice, but the balance shown (and the funded-invite test) reads 15M too low.
// ^invite-hold-flake. When a fixed client is synced, this fails: make it a plain `it`.
import { describe, expect, it } from "vitest";
import { createMeter } from "../src/vendor/tally/meter.js";

function fakeTally() {
  let held = 50_000_000, leased = 0;
  let gate: Promise<void> | null = null;
  const view = () => ({ held_microdollars: held, leased_microdollars: leased, lease_expires_at: Date.now() + 3_600_000 });
  const fetch = async (req: Request) => {
    const path = new URL(req.url).pathname;
    const body = await req.json() as { want_microdollars?: number; items?: { amount_microdollars: number }[] };
    if (path === "/v1/service/leases") {
      leased = Math.min(held, Math.max(leased, body.want_microdollars ?? 0));
      return Response.json(view());
    }
    for (const it of body.items!) { held -= it.amount_microdollars; leased -= it.amount_microdollars; }
    if (gate) await gate; // tally has settled; its answer is still on the way
    return Response.json({ results: body.items!.map((it) => ({ accepted_microdollars: it.amount_microdollars, ...view() })) });
  };
  return { fetch, hold: (p: Promise<void>) => { gate = p; } };
}

function memoryStorage() {
  const m = new Map<string, unknown>();
  return {
    get: async (k: string) => m.get(k),
    put: async (k: string, v: unknown) => { m.set(k, structuredClone(v)); },
    delete: async (k: string) => { m.delete(k); },
    list: async ({ prefix }: { prefix: string }) => new Map([...m].filter(([k]) => k.startsWith(prefix))),
  };
}

describe("tally client allowance view", () => {
  it.fails("does not subtract a settlement twice when refreshed while it is in flight", async () => {
    const tally = fakeTally();
    const meter = createMeter({ service: "subetha", ledger: { fetch: tally.fetch, key: "k" }, storage: memoryStorage() });
    await meter.refresh("a");
    await meter.authorize("a", 15_000_000);
    expect((await meter.state("a")).allowance_microdollars).toBe(35_000_000);

    let release!: () => void;
    tally.hold(new Promise<void>((r) => { release = r; }));
    const flushing = meter.flush("a");
    await new Promise((r) => setTimeout(r, 10));
    await meter.refresh("a");
    const during = (await meter.state("a")).allowance_microdollars;
    release();
    await flushing;
    expect(during).toBe(35_000_000); // client-v0.1.1 shows 20_000_000
  });
});
