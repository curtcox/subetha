import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  applyReconciliation, generatePrices, parseInvoiceCsv, reconcileInvoices, renderReconcileReport,
  type CostsFile, type InvoiceLine, type MeteringSummary,
} from "../src/index.ts";

const costs = parse(readFileSync(new URL("../costs.yaml", import.meta.url), "utf8")) as CostsFile;
const table = generatePrices(costs);

describe("invoice reconciliation (PRINCIPLES.md §4.1.7)", () => {
  it("parses CSV invoices with headers, quoted fields, and currency formatting", () => {
    const csv = [
      'Product,Amount',
      '"Workers Requests","$1.25"',
      '"Durable Objects Requests",0.45',
      '"Workers Paid Base Plan","$5.00"',
      '"Zero line",0',
    ].join("\n");
    const lines = parseInvoiceCsv(csv, "cloudflare");
    expect(lines).toEqual([
      { provider: "cloudflare", category: "Workers Requests", usd: 1.25 },
      { provider: "cloudflare", category: "Durable Objects Requests", usd: 0.45 },
      { provider: "cloudflare", category: "Workers Paid Base Plan", usd: 5 },
    ]);
  });

  it("compares modeled costs against Cloudflare & Twilio invoices and suggests adjustments", () => {
    // 100,000 publishes: modeled worker_request = 100,000 * 0.0000003 = $0.03, do_request = $0.015.
    // 1,000 US SMS deliveries: modeled twilio = 1,000 * 0.0083 = $8.30, carrier_fee = $3.00.
    const metering: MeteringSummary = {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-12-01T00:00:00.000Z",
      skus: {
        publish: { events: 100_000, revenue_micros: 600_000 },
        deliver_sms_us: { events: 1_000, revenue_micros: 20_000_000 },
      },
    };
    const invoices: InvoiceLine[] = [
      { provider: "cloudflare", category: "Workers Paid Base Plan", usd: 5.0 },
      { provider: "cloudflare", category: "Workers Requests", usd: 0.06 }, // 2x modeled ($0.03)
      { provider: "cloudflare", category: "Durable Objects Requests", usd: 0.015 }, // exact match
      { provider: "twilio", category: "phonenumbers-local", usd: 1.15 }, // fixed
      { provider: "twilio", category: "sms-outbound", usd: 10.375 }, // 1.25x modeled ($8.30)
      { provider: "twilio", category: "sms-messages-carrierfees", usd: 3.0 }, // exact match
      { provider: "twilio", category: "mystery-fee", usd: 0.25 }, // unmapped
    ];

    const res = reconcileInvoices(costs, table, metering, invoices, { threshold: 0.05 });
    expect(res.total_fixed_invoiced_usd).toBeCloseTo(6.15, 4);
    expect(res.unmapped_lines).toEqual([{ provider: "twilio", category: "mystery-fee", usd: 0.25 }]);

    const workerGap = res.components.find((c) => c.component === "worker_request")!;
    expect(workerGap.modeled_usd).toBeCloseTo(0.03, 6);
    expect(workerGap.invoiced_usd).toBeCloseTo(0.06, 6);
    expect(workerGap.ratio).toBe(2);
    expect(workerGap.needs_adjustment).toBe(true);

    const twilioGap = res.components.find((c) => c.component === "twilio")!;
    expect(twilioGap.modeled_usd).toBeCloseTo(8.3, 4);
    expect(twilioGap.invoiced_usd).toBeCloseTo(10.375, 4);
    expect(twilioGap.ratio).toBe(1.25);
    expect(twilioGap.needs_adjustment).toBe(true);

    const doGap = res.components.find((c) => c.component === "do_request")!;
    expect(doGap.needs_adjustment).toBe(false);

    // Suggested adjustment for deliver_sms_us.twilio is ~1.25x current ($0.0083 -> ~$0.01038)
    const smsAdj = res.adjustments.find((a) => a.sku === "deliver_sms_us" && a.component === "twilio")!;
    expect(smsAdj.suggested_usd).toBeGreaterThan(smsAdj.current_usd);
    expect(smsAdj.suggested_usd / smsAdj.current_usd).toBeCloseTo(1.25, 2);

    // Applying upward adjustments keeps the price table valid under all pricing invariants.
    const updated = applyReconciliation(costs, res);
    expect(updated.skus.deliver_sms_us!.components.twilio).toBe(smsAdj.suggested_usd);
    expect(updated.skus.publish!.components.worker_request).toBeCloseTo(0.0000006, 9);
    expect(() => generatePrices(updated)).not.toThrow();

    // Report renders readable Markdown.
    const md = renderReconcileReport(res);
    expect(md).toContain("# Invoice reconciliation report");
    expect(md).toContain("`deliver_sms_us`");
    expect(md).toContain("mystery-fee");
  });

  it("does not decrease component costs unless allowDecrease is set", () => {
    const metering: MeteringSummary = {
      from: "2026-11-01T00:00:00.000Z",
      to: "2026-12-01T00:00:00.000Z",
      skus: { deliver_sms_us: { events: 1_000, revenue_micros: 20_000_000 } },
    };
    const invoices: InvoiceLine[] = [
      { provider: "twilio", category: "sms-outbound", usd: 4.15 }, // 0.5x modeled ($8.30)
    ];
    const res = reconcileInvoices(costs, table, metering, invoices);
    const conservative = applyReconciliation(costs, res);
    expect(conservative.skus.deliver_sms_us!.components.twilio).toBe(costs.skus.deliver_sms_us!.components.twilio);
    const decreased = applyReconciliation(costs, res, { allowDecrease: true });
    expect(decreased.skus.deliver_sms_us!.components.twilio).toBeLessThan(costs.skus.deliver_sms_us!.components.twilio!);
  });
});
