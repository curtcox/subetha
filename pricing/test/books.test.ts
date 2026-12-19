import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  classifyLossBudget,
  compileMonthlyBooks,
  computeReserveTarget,
  renderBooksMarkdown,
  renderReviewLogRow,
  type FixedCostsFile,
  type CostsFile,
  type ReservePolicyFile,
} from "../src/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixedCosts = parse(readFileSync(join(root, "fixed-costs.yaml"), "utf8")) as FixedCostsFile;
const reservePolicy = parse(readFileSync(join(root, "reserve.yaml"), "utf8")) as ReservePolicyFile;

describe("reserve model, loss budget, and monthly books (^loss-budget-prep)", () => {
  it("follows the owner's decision: $300 a year, with the incident buffer equal to it", () => {
    expect(reservePolicy.loss_budget.annual_usd).toBe(300);
    expect(reservePolicy.loss_budget.monthly_usd * 12).toBe(reservePolicy.loss_budget.annual_usd);
    expect(reservePolicy.reserve.incident_buffer_usd).toBe(reservePolicy.loss_budget.annual_usd);
  });

  it("bounds prepaid work by the margin every price keeps in costs.yaml", () => {
    const { policy } = parse(readFileSync(join(root, "costs.yaml"), "utf8")) as CostsFile;
    expect(reservePolicy.reserve.prepaid_obligation_share).toBeCloseTo(policy.kept_factor! * (1 - policy.min_margin), 10);
    expect(computeReserveTarget(fixedCosts, reservePolicy, 1000).prepaid_obligations_usd).toBe(782);
  });

  it("computes the target reserve from fixed-costs.yaml and reserve.yaml", () => {
    const target = computeReserveTarget(fixedCosts, reservePolicy);
    expect(target.monthly_fixed_usd).toBe(12.99);
    expect(target.fixed_cost_months).toBe(12);
    expect(target.fixed_cost_runway_usd).toBe(155.88);
    expect(target.prepaid_obligations_usd).toBe(0);
    expect(target.chargeback_buffer_usd).toBe(0);
    expect(target.incident_buffer_usd).toBe(300);
    expect(target.target_usd).toBe(455.88);
  });

  it("classifies loss budget thresholds across ok, warn, critical, and exceeded", () => {
    expect(classifyLossBudget(0, reservePolicy)).toEqual({ pct: 0, status: "ok" });
    expect(classifyLossBudget(12.5, reservePolicy)).toEqual({ pct: 50, status: "warn" });
    expect(classifyLossBudget(20, reservePolicy)).toEqual({ pct: 80, status: "critical" });
    expect(classifyLossBudget(27.5, reservePolicy)).toEqual({ pct: 110, status: "exceeded" });
  });

  it("compiles a profitable month and renders books markdown and review log row", () => {
    const report = compileMonthlyBooks({
      period: "2026-12",
      metering: {
        from: "2026-12-01T00:00:00.000Z",
        to: "2027-01-01T00:00:00.000Z",
        total_revenue_micros: 200_000_000, // $200.00
        skus: { publish: { events: 100_000, revenue_micros: 200_000_000 } },
      },
      invoices: [
        { provider: "cloudflare", category: "workers_requests", usd: 30 },
        { provider: "twilio", category: "sms-outbound", usd: 20 },
      ],
      fixedCosts,
      policy: reservePolicy,
      openingReserveUsd: 500,
    });

    expect(report.revenue_usd).toBe(200);
    expect(report.provider_cost_usd).toBe(50);
    expect(report.gross_margin_usd).toBe(150);
    expect(report.fixed_cost_usd).toBe(12.99);
    expect(report.operating_net_usd).toBe(137.01);
    expect(report.loss_budget_burn_usd).toBe(0);
    expect(report.loss_budget_status).toBe("ok");
    expect(report.closing_reserve_usd).toBe(637.01);
    expect(report.reserve_target.target_usd).toBe(612.28); // 155.88 + 0.782 × 200 + 300
    expect(report.reserve_shortfall_usd).toBe(0);
    expect(report.reserve_coverage_ratio).toBeGreaterThan(1);

    const md = renderBooksMarkdown(report);
    expect(md).toContain("### 2026-12 (2026-12-01 to 2027-01-01)");
    expect(md).toContain("| Metered revenue | $200.00 |");
    expect(md).toContain("| **Operating net** | **$137.01** |");
    expect(md).toContain("Provider breakdown: cloudflare $30.00, twilio $20.00.");

    const row = renderReviewLogRow(report, { date: "2027-01-05", reviewer: "curt", action: "Reserve target met" });
    expect(row).toContain("| 2027-01-05 | 2026-12 | curt | $137.01 | 0.0% (ok) |");
  });

  it("flags an operating loss or loss event that exceeds the monthly loss budget", () => {
    const report = compileMonthlyBooks({
      period: "2026-12",
      metering: {
        from: "2026-12-01T00:00:00.000Z",
        to: "2027-01-01T00:00:00.000Z",
        total_revenue_micros: 10_000_000, // $10.00
        skus: {},
      },
      invoices: [{ provider: "cloudflare", category: "workers_requests", usd: 15 }],
      fixedCosts,
      policy: reservePolicy,
      openingReserveUsd: 350,
      trailingRevenueUsd: 100,
      lossEventsUsd: 35,
    });

    expect(report.operating_net_usd).toBe(-52.99);
    expect(report.loss_budget_burn_usd).toBe(52.99);
    expect(report.loss_budget_status).toBe("exceeded");
    expect(report.closing_reserve_usd).toBe(297.01);
    expect(report.reserve_shortfall_usd).toBe(237.07); // 155.88 + 78.20 + 300 − 297.01
  });
});
