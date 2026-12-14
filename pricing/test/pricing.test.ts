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
  it("property: any positive costs with markup ≥ 0.2 and floor > 0 yield a valid table", () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 200; i++) {
      const c = clone();
      for (const s of Object.values(c.skus)) {
        for (const k of Object.keys(s.components)) s.components[k] = rnd() * 10 ** -(2 + Math.floor(rnd() * 6));
        s.markup = 0.36 + rnd() * 2; // × min tier factor 0.5 → ≥ 0.18 → margin ≥ 15.3%
        s.floor_usd = 1e-8 + rnd() * 1e-5;
      }
      const t = generatePrices(c);
      for (const s of Object.values(t.skus)) for (const m of Object.values(s.margin)) expect(m).toBeGreaterThanOrEqual(0.15);
    }
  });
});

describe("runtime helpers", () => {
  it("prices actions in µ$", () => {
    expect(actionPriceMicros(committed, "publish")).toBe(6);
    expect(actionPriceMicros(committed, "deliver_sms_us", "standard", 3)).toBe(3 * committed.skus.deliver_sms_us!.price_nanos.standard! / 1000);
    expect(() => actionPriceMicros(committed, "nope")).toThrow();
  });
  it("accrues rent in nanos", () => expect(rentNanos(committed, "retention_message_day", 10)).toBe(1000));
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
    const warnings = ceilingWarnings(committed, costs);
    expect(warnings.some((w) => w.sku === "publish" && w.tier === "standard")).toBe(true);
    expect(warnings.some((w) => w.sku === "deliver_mcp" && w.tier === "standard")).toBe(true);

    const documented = clone();
    documented.skus.publish!.ceiling_reason = "floor dominates micro-transaction cost";
    const after = ceilingWarnings(committed, documented);
    expect(after.some((w) => w.sku === "publish")).toBe(false);
    expect(after.length).toBe(warnings.length - committed.tiers.length);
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

  it("enforces k on kept-revenue margins in generatePrices and livePriceMicros", () => {
    const c = clone();
    c.policy.kept_factor = 0.92;
    try {
      generatePrices(c);
      expect.unreachable();
    } catch (e) {
      const violations = (e as PricingInvariantError).violations;
      expect(violations.length).toBeGreaterThanOrEqual(12);
      expect(violations.some((v) => v.startsWith("site_event@standard:"))).toBe(true);
      expect(violations.some((v) => v.startsWith("deliver_sms_intl@volume:"))).toBe(true);
    }

    // With markups raised enough to clear 15% on kept revenue (k = 0.92), generation succeeds
    // and livePriceMicros enforces the same kept-revenue floor.
    const repriced = clone();
    repriced.policy.kept_factor = 0.92;
    for (const s of Object.values(repriced.skus)) s.markup = Math.max(s.markup ?? repriced.policy.markup, 0.6);
    const table = generatePrices(repriced);
    expect(table.kept_factor).toBe(0.92);
    const intl = table.skus.deliver_sms_intl!;
    const p = livePriceMicros(table, "deliver_sms_intl", "twilio", 0.05, "volume")!;
    expect(p).toBeGreaterThan(0);
    const cost = (intl.cost_nanos - intl.components_nanos.twilio! + 0.05 * 1e9) / 1000;
    expect((0.92 * p - cost) / (0.92 * p)).toBeGreaterThanOrEqual(table.min_margin);

    // A table whose live-priced SKU has thin volume markup is rejected by livePriceMicros under k = 0.92.
    const thinTable: PriceTable = { ...committed, kept_factor: 0.92 };
    expect(livePriceMicros(thinTable, "deliver_sms_intl", "twilio", 0.05, "volume")).toBeNull();
    expect(livePriceMicros(thinTable, "deliver_sms_intl", "twilio", 0.05, "standard")).not.toBeNull();
  });
});
