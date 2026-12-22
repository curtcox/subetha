import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  actionPriceMicros, ceilingWarnings, generatePrices, livePriceMicros, PricingInvariantError, rentNanos, skuForTransport, tierFor, topupSplit,
  type CostsFile, type PriceTable,
} from "../src/index.ts";

const costs = parse(readFileSync(new URL("../costs.yaml", import.meta.url), "utf8")) as CostsFile;
const committed = JSON.parse(readFileSync(new URL("../generated/prices.json", import.meta.url), "utf8")) as PriceTable;
const clone = (): CostsFile => structuredClone(costs);

describe("generated price table", () => {
  it("is in sync with costs.yaml", () => expect(generatePrices(costs)).toEqual(committed));

  it("carries operator and platform labels", () => {
    expect(committed.operator).toBe("subetha.us");
    expect(committed.platform).toBe("Cloudflare Workers (Workers Paid)");
  });

  it("every SKU at every tier has price > cost and margin ≥ min_margin", () => {
    for (const [id, s] of Object.entries(committed.skus)) for (const t of committed.tiers) {
      const p = s.price_nanos[t.id]!;
      expect(p, id).toBeGreaterThan(s.cost_nanos);
      expect((p - s.cost_nanos) / p, `${id}@${t.id}`).toBeGreaterThanOrEqual(committed.min_margin);
    }
  });

  it("action SKUs are whole micro-dollars", () => {
    for (const s of Object.values(committed.skus)) if (s.charge === "action") for (const p of Object.values(s.price_nanos)) expect(p % 1000).toBe(0);
  });

  it("every relay transport has a SKU; edge transports have none", () => {
    for (const t of ["ws", "sse", "poll", "webpush", "apns", "fcm", "webhook", "email", "slack", "discord", "telegram", "matrix", "mqtt", "sms", "voice", "whatsapp", "mcp", "lxmf", "meshtastic", "topic"]) expect(skuForTransport(committed, t), t).not.toBeNull();
    for (const t of ["ble", "audio", "qr", "lan"]) expect(skuForTransport(committed, t)).toBeNull();
  });
});

describe("invariants reject bad configs", () => {
  it("rejects blank operator or platform labels", () => {
    const c = clone();
    c.operator = "  ";
    c.platform = "";
    expect(() => generatePrices(c)).toThrow(/operator label[\s\S]*platform label/);
  });
  it("rejects a SKU whose markup is too thin", () => {
    const c = clone();
    c.skus.deliver_sms_us!.markup = 0.05;
    c.skus.deliver_sms_us!.floor_usd = 0.00001;
    expect(() => generatePrices(c)).toThrow(PricingInvariantError);
  });
  it("rejects a top-up fee below Stripe's worst case", () => {
    const c = clone();
    c.topup.fee_percent = 2.9;
    expect(() => generatePrices(c)).toThrow(/topup/);
  });
  it("rejects zero floors and duplicate transport mappings", () => {
    const c = clone();
    c.skus.publish!.floor_usd = 0;
    c.skus.deliver_slack!.transports = ["slack", "webhook"];
    try {
      generatePrices(c);
      expect.unreachable();
    } catch (e) {
      const v = (e as PricingInvariantError).violations.join("\n");
      expect(v).toMatch(/floor_usd/);
      expect(v).toMatch(/transport webhook/);
    }
  });
  it("keeps every generated SKU and tier above the minimum margin", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const minMargin = costs.policy.min_margin;
    const failures: string[] = [];
    for (let i = 0; i < 200; i++) {
      const c = clone();
      for (const s of Object.values(c.skus)) {
        for (const k of Object.keys(s.components)) s.components[k] = rnd() * 10 ** -(2 + Math.floor(rnd() * 6));
        s.markup = 0.36 + rnd() * 2; // × min tier factor 0.5 → ≥ 0.18 → margin ≥ 15.3%
        s.floor_usd = 1e-8 + rnd() * 1e-5;
      }
      const t = generatePrices(c);
      for (const [sku, price] of Object.entries(t.skus)) {
        for (const [tier, margin] of Object.entries(price.margin)) {
          if (!(margin >= minMargin)) failures.push(`case ${i + 1}: ${sku}@${tier} margin ${margin}, expected at least ${minMargin}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("runtime helpers", () => {
  it("prices actions in µ$", () => {
    expect(actionPriceMicros(committed, "publish")).toBe(committed.skus.publish!.price_nanos.standard! / 1000);
    expect(actionPriceMicros(committed, "deliver_sms_us", "standard", 3)).toBe(3 * committed.skus.deliver_sms_us!.price_nanos.standard! / 1000);
    expect(() => actionPriceMicros(committed, "nope")).toThrow();
  });
  it("prices every per-call action above its measured ledger writes", () => {
    const rows = (id: string) => (costs.skus[id]!.components.do_rows_written ?? 0) + (costs.skus[id]!.components.d1_rows_written ?? 0);
    const queued = ["deliver_push", "deliver_webhook", "deliver_slack", "deliver_discord", "deliver_telegram", "deliver_matrix", "deliver_topic", "deliver_mqtt", "deliver_email"];
    for (const id of queued) expect(Math.round(rows(id) * 1e6), id).toBe(19);
    // A charge is 6 rows with a device signature (5 with a token, 4 without, 2 more if once-only) and its journal copy 2, plus what each writes itself.
    const direct = { ask: 8, transform: 8, transform_setup: 21, as_me_send: 10, scheduled_publish: 18, chat_search_query: 8, attachment_upload: 6, guarded_voice_screen: 17, account_summary: 11, record_change: 14, key_upload: 3, chat_change: 14, chat_setup: 26, chat_workspace: 39, site_event: 10, inbound_email: 10, chat_link_preview: 8, chat_semantic_index: 20, chat_semantic_query: 16 };
    for (const [id, n] of Object.entries(direct)) expect(Math.round(rows(id) * 1e6), id).toBe(n);
    expect(Math.round(rows("chat_thumbnail") * 1e6), "chat_thumbnail").toBe(16);
    const floorOnly = ["publish", "api_request", "inbound_telegram", ...queued.filter((id) => id !== "deliver_email"), ...Object.keys(direct)];
    for (const id of floorOnly) {
      const s = committed.skus[id]!;
      for (const m of Object.values(s.margin)) { expect(m, id).toBeGreaterThanOrEqual(0.15); expect(m, id).toBeLessThan(0.2); }
    }
    for (const id of ["deliver_email", "chat_thumbnail"]) {
      const s = committed.skus[id]!;
      for (const m of Object.values(s.margin)) { expect(m, id).toBeGreaterThanOrEqual(0.15); expect(m, id).toBeLessThan(0.5); }
    }
  });
  it("covers what billing a connection and batched rent write, at every tier", () => {
    const s = committed.skus.connection_hour!;
    expect(s.price_nanos.standard).toBe(3000);
    for (const id of ["connection_hour", "device_day", "endpoint_day", "chat_archive_mb_day", "chat_search_mb_day"]) {
      const sku = committed.skus[id]!;
      expect((costs.skus[id]!.components.do_rows_written ?? 0) + (costs.skus[id]!.components.d1_rows_written ?? 0), id).toBeGreaterThan(0);
      for (const m of Object.values(sku.margin)) { expect(m, id).toBeGreaterThanOrEqual(0.15); expect(m, id).toBeLessThan(0.5); }
    }
  });
  it("accrues rent in nanos", () => expect(rentNanos(committed, "retention_message_day", 10)).toBe(810));
  it("splits top-ups", () => {
    const { feeMicros, creditMicros } = topupSplit(committed, 20_000_000);
    expect(feeMicros).toBe(900_000 + 350_000);
    expect(creditMicros).toBe(20_000_000 - 1_250_000);
    expect(() => topupSplit(committed, 1_000_000)).toThrow();
  });
  it("picks tiers", () => {
    expect(tierFor(committed, 0)).toBe("standard");
    expect(tierFor(committed, 600_000_000)).toBe("bulk");
    expect(tierFor(committed, 6_000_000_000)).toBe("volume");
  });
});

describe("live per-destination prices (rule 5)", () => {
  it("reproduces the static price when the provider price equals the reference component", () => {
    for (const sku of ["deliver_sms_intl", "deliver_voice_intl"]) for (const t of committed.tiers) {
      const ref = committed.skus[sku]!.components_nanos.twilio! / 1e9;
      expect(livePriceMicros(committed, sku, "twilio", ref, t.id)).toBe(committed.skus[sku]!.price_nanos[t.id]! / 1000);
    }
  });
  it("keeps the margin floor at every provider price and tier, and never gets cheaper as cost rises", () => {
    for (const t of committed.tiers) {
      let last = 0;
      for (const usd of [0.0001, 0.003, 0.0217, 0.0731, 0.15, 0.49]) {
        const p = livePriceMicros(committed, "deliver_sms_intl", "twilio", usd, t.id)!;
        const s = committed.skus.deliver_sms_intl!;
        const cost = (s.cost_nanos - s.components_nanos.twilio! + usd * 1e9) / 1000;
        expect((p - cost) / p).toBeGreaterThanOrEqual(committed.min_margin);
        expect(p).toBeGreaterThanOrEqual(last);
        last = p;
      }
    }
  });
  it("rejects unknown prices and SKUs", () => {
    expect(livePriceMicros(committed, "deliver_sms_intl", "twilio", 0)).toBeNull();
    expect(livePriceMicros(committed, "deliver_sms_intl", "twilio", Number.NaN)).toBeNull();
    expect(livePriceMicros(committed, "nope", "twilio", 0.05)).toBeNull();
  });
});

describe("margin ceiling warnings (PRINCIPLES.md §4.2.2)", () => {
  it("flags SKU-tier pairs above the 50% kept-revenue ceiling unless ceiling_reason is set", () => {
    // Every SKU over the ceiling is listed with a reason and a plan.
    expect(ceilingWarnings(committed, costs)).toEqual([]);
    for (const s of Object.values(costs.skus)) if (s.ceiling_reason) expect(s.ceiling_reason).toMatch(/Plan: /);

    const undocumented = clone();
    delete undocumented.skus.deliver_live!.ceiling_reason;
    const warnings = ceilingWarnings(committed, undocumented);
    expect(warnings.map((w) => `${w.sku}@${w.tier}`)).toEqual(committed.tiers.map((t) => `deliver_live@${t.id}`));
  });
});

describe("kept revenue factor k (PRINCIPLES.md §4.2.1, §4.2.3)", () => {
  it("rejects out-of-range policy.kept_factor", () => {
    for (const bad of [0, -0.5, 1.01, Number.NaN]) {
      const c = clone();
      c.policy.kept_factor = bad;
      expect(() => generatePrices(c)).toThrow(/kept_factor/);
    }
  });

  it("keeps the margin floor on kept revenue at every SKU and tier", () => {
    expect(committed.kept_factor).toBe(0.92);
    for (const [id, s] of Object.entries(committed.skus)) for (const t of committed.tiers) {
      const kept = 0.92 * s.price_nanos[t.id]!;
      expect((kept - s.cost_nanos) / kept, `${id}@${t.id}`).toBeGreaterThanOrEqual(0.15);
    }
  });

  it("stops a volume discount at the floor, without raising the undiscounted price", () => {
    const sms = committed.skus.deliver_sms_us!;
    expect(sms.price_nanos).toEqual({ standard: 16_602_000, bulk: expect.any(Number), volume: Math.ceil(sms.cost_nanos / (0.92 * 0.85) / 1000) * 1000 });
    expect(sms.price_nanos.volume).toBeLessThan(sms.price_nanos.bulk!);
    // A cost model whose standard price breaks the floor is still refused, not raised.
    const c = clone();
    c.skus.site_event!.floor_usd = 0.000008;
    expect(() => generatePrices(c)).toThrow(/site_event@standard: margin/);
  });

  it("prices live destinations at every tier, and rejects a thin undiscounted markup", () => {
    const s = committed.skus.deliver_sms_intl!;
    for (const usd of [0.003, 0.05, 0.49, 1.5]) for (const t of committed.tiers) {
      const p = livePriceMicros(committed, "deliver_sms_intl", "twilio", usd, t.id)!;
      const cost = (s.cost_nanos - s.components_nanos.twilio! + usd * 1e9) / 1000;
      expect((0.92 * p - cost) / (0.92 * p), `${usd}@${t.id}`).toBeGreaterThanOrEqual(0.15);
    }
    const thin: PriceTable = { ...committed, skus: { ...committed.skus, deliver_sms_intl: { ...s, markup: 0.1 } } };
    for (const t of committed.tiers) expect(livePriceMicros(thin, "deliver_sms_intl", "twilio", 0.05, t.id)).toBeNull();
  });
});
