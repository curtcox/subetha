// Operator metering export endpoint for invoice reconciliation (PRINCIPLES.md §4.1.7).
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/types.ts";
import { BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const OP_HEADERS = { "x-operator-token": "operator-test" };

describe("GET /v1/operator/metering", () => {
  it("requires the operator token and validates time bounds", async () => {
    expect((await SELF.fetch(`${BASE}/v1/operator/metering`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/operator/metering`, { headers: { "x-operator-token": "wrong" } })).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/operator/metering?from=not-a-date`, { headers: OP_HEADERS })).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/v1/operator/metering?from=2026-12-10T00:00:00Z&to=2026-12-01T00:00:00Z`, { headers: OP_HEADERS })).status).toBe(400);
  });

  it("aggregates net metered revenue and events per SKU from ledger_journal", async () => {
    const a = await bootstrap("opmeter", 10);
    const t0 = Date.UTC(2026, 10, 1); // 2026-11-01T00:00:00Z
    const t1 = Date.UTC(2026, 10, 15);
    const t2 = Date.UTC(2026, 11, 1); // 2026-12-01T00:00:00Z

    // Seed journal rows: publish reserve, SMS reserve + partial settle release, full release, and an out-of-window row.
    await E.DB.batch([
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 101, 'reserve', -6, 'pub:1', 9999994, 6, ?, 'sku=publish')").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 102, 'reserve', -20000, 'dlv:sms1', 9979994, 20000, ?, 'sku=deliver_sms_us')").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 103, 'settle', 5000, 'dlv:sms1', 9984994, 0, ?, 'actual=15000')").bind(a.account_id, t1 + 1000),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 104, 'reserve', -10000, 'dlv:sms2', 9974994, 10000, ?, 'sku=deliver_sms_us')").bind(a.account_id, t1 + 2000),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 105, 'release', 10000, 'dlv:sms2', 9984994, 0, ?, 'failed')").bind(a.account_id, t1 + 3000),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 109, 'charge', -7, 'inmail:1', 0, 0, ?, 'tally=7;sku=inbound_email,payer=x')").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 110, 'charge', -3, 'rent:ep:old', 0, 0, ?, 'sku=rent')").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 111, 'charge', -2, 'rent:2026-11-15', 0, 0, ?, 'sku=rent;authority=dba')").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 112, 'charge', -4, 'dup:1', 0, 0, ?, NULL)").bind(a.account_id, t1),
      // A topic's lease: 100 µ$ spent, 60 of it on the owner's own ten publishes.
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 107, 'lease', -10000, 'lease:@opmeter/x:1', 0, 0, ?, NULL)").bind(a.account_id, t1),
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 108, 'lease_return', 9900, 'lease:@opmeter/x:1', 0, 0, ?, 'pub=60 n=10 topic=@opmeter/x')").bind(a.account_id, t1 + 1000),
      // Out-of-window entry should be excluded.
      E.DB.prepare("INSERT INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, 106, 'reserve', -99999, 'pub:old', 9884995, 99999, ?, 'sku=publish')").bind(a.account_id, t0 - 10_000),
    ]);

    const r = await SELF.fetch(`${BASE}/v1/operator/metering?from=${encodeURIComponent(new Date(t0).toISOString())}&to=${encodeURIComponent(new Date(t2).toISOString())}`, { headers: OP_HEADERS });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { total_revenue_micros: number; skus: Record<string, { events: number; revenue_micros: number }> };
    expect(body.skus.publish).toEqual({ events: 11, revenue_micros: 66 });
    expect(body.skus.inbound_email).toEqual({ events: 1, revenue_micros: 7 });
    expect(body.skus.deliver_live).toEqual({ events: 0, revenue_micros: 40 });
    expect(body.skus.deliver_sms_us).toEqual({ events: 1, revenue_micros: 15_000 });
    expect(body.skus.endpoint_day).toEqual({ events: 1, revenue_micros: 3 });
    expect(body.skus.api_request).toEqual({ events: 1, revenue_micros: 4 });
    expect(body.skus.unattributed).toEqual({ events: 1, revenue_micros: 2 });
    expect(body.total_revenue_micros).toBe(15_122);
  });
});
