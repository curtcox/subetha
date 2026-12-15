// Relay-wide circuit breaker, operator circuits endpoint, and daily spend cap check (PRINCIPLES.md §4.3.1, ^loss-budget-prep).
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { checkRelayDailyCap, clearRelayCircuit, CIRCUIT_KEY } from "../src/cron.ts";
import type { Env } from "../src/types.ts";
import { BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const OP_HEADERS = { "x-operator-token": "operator-test", "content-type": "application/json" };

afterEach(async () => {
  await clearRelayCircuit(E);
  await E.CACHE.delete(CIRCUIT_KEY);
});

describe("relay-wide circuit breaker (^loss-budget-prep)", () => {
  it("requires X-Operator-Token and validates PUT /v1/operator/circuits", async () => {
    expect((await SELF.fetch(`${BASE}/v1/operator/circuits`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/operator/circuits`, { headers: { "x-operator-token": "wrong" } })).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/operator/circuits`, { method: "PUT", headers: OP_HEADERS, body: JSON.stringify({ circuit: "other", open: true }) })).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/v1/operator/circuits`, { method: "PUT", headers: OP_HEADERS, body: JSON.stringify({ circuit: "relay", open: "yes" }) })).status).toBe(400);
  });

  it("trips and clears circuit:relay via operator API, exposes status, and blocks live publishes while allowing dry runs", async () => {
    const a = await bootstrap("rcirc", 5);

    // Initially closed.
    const s0 = (await (await SELF.fetch(`${BASE}/v1/status`)).json()) as { relay_circuit: string | null };
    expect(s0.relay_circuit).toBeNull();

    // Trip relay circuit.
    const trip = await SELF.fetch(`${BASE}/v1/operator/circuits`, {
      method: "PUT",
      headers: OP_HEADERS,
      body: JSON.stringify({ circuit: "relay", open: true, reason: "cloudflare billing alert", ttl_s: 3600 }),
    });
    expect(trip.status).toBe(200);
    expect((await trip.json()) as { relay: string | null }).toMatchObject({ relay: "open: cloudflare billing alert" });

    const s1 = (await (await SELF.fetch(`${BASE}/v1/status`)).json()) as { relay_circuit: string | null };
    expect(s1.relay_circuit).toBe("open: cloudflare billing alert");

    // Live publish is blocked with 503 provider_unavailable.
    const blocked = await SELF.fetch(`${BASE}/@rcirc/alerts`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}` },
      body: "should fail while circuit is open",
    });
    expect(blocked.status).toBe(503);
    expect(((await blocked.json()) as { error: string }).error).toBe("provider_unavailable");

    // Dry-run still succeeds for operator/client diagnostics.
    const dry = await SELF.fetch(`${BASE}/@rcirc/alerts`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}`, "x-dry-run": "1" },
      body: "dry run ok",
    });
    expect(dry.status).toBe(200);

    // Clear relay circuit and publish succeeds again.
    const clear = await SELF.fetch(`${BASE}/v1/operator/circuits`, {
      method: "PUT",
      headers: OP_HEADERS,
      body: JSON.stringify({ circuit: "relay", open: false }),
    });
    expect(clear.status).toBe(200);
    expect((await clear.json()) as { relay: string | null }).toMatchObject({ relay: null });

    const ok = await SELF.fetch(`${BASE}/@rcirc/alerts`, {
      method: "POST",
      headers: { authorization: `Bearer ${a.token}` },
      body: "back online",
    });
    expect(ok.status).toBe(200);
  });

  it("checkRelayDailyCap trips circuit:relay when prior-day metered spend exceeds RELAY_DAILY_COST_CAP_MICROS", async () => {
    const a = await bootstrap("rcap", 50);
    const now = Date.UTC(2026, 11, 14, 3, 17, 0); // 2026-12-14 03:17 UTC
    const yesterdayNoon = Date.UTC(2026, 11, 13, 12, 0, 0);

    // Disabled when cap env var is unset.
    expect(await checkRelayDailyCap(E, now)).toBeNull();

    await E.DB.prepare(
      "INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 501, 'reserve', -15000000, 'pub:cap1', 35000000, 15000000, ?, 'sku=publish')",
    ).bind(a.account_id, yesterdayNoon).run();

    const envWithCap = { ...E, RELAY_DAILY_COST_CAP_MICROS: "10000000" }; // $10 cap vs $15 spend
    const res = await checkRelayDailyCap(envWithCap, now);
    expect(res).toEqual({ tripped: true, spendMicros: 15_000_000, capMicros: 10_000_000 });

    const circuits = (await (await SELF.fetch(`${BASE}/v1/operator/circuits`, { headers: OP_HEADERS })).json()) as { relay: string | null };
    expect(circuits.relay).toContain("daily relay spend cap exceeded");
  });
});
