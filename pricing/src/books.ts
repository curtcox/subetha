// Reserve target model, loss-budget evaluation, monthly published books, and review-log helpers
// (PRINCIPLES.md §4.3.1, §4.3.3, §4.3.4, §4.3.5; ^loss-budget-prep).
import type { FixedCostsFile } from "./generate.ts";
import type { InvoiceLine, MeteringSummary } from "./reconcile.ts";

export interface ReservePolicyFile {
  status?: string;
  owner_review_required?: boolean;
  loss_budget: {
    monthly_usd: number;
    annual_usd: number;
    warn_fraction: number;
    critical_fraction: number;
  };
  reserve: {
    fixed_cost_months: number;
    /** Share of the last twelve months' revenue that prepaid work can still cost. */
    prepaid_obligation_share: number;
    chargeback_buffer_usd: number;
    incident_buffer_usd: number;
    healthy_coverage_ratio: number;
  };
  review: {
    cadence_days: number;
    books_doc: string;
    review_log_doc: string;
  };
}

export interface ReserveTarget {
  monthly_fixed_usd: number;
  fixed_cost_months: number;
  fixed_cost_runway_usd: number;
  prepaid_obligations_usd: number;
  chargeback_buffer_usd: number;
  incident_buffer_usd: number;
  target_usd: number;
}

export type LossBudgetStatus = "ok" | "warn" | "critical" | "exceeded";

export interface MonthlyBooksInput {
  /** Period label, e.g. "2026-12". */
  period: string;
  metering: MeteringSummary;
  invoices: InvoiceLine[];
  fixedCosts: FixedCostsFile;
  policy: ReservePolicyFile;
  openingReserveUsd: number;
  /** Revenue over the twelve months ending with this period. Defaults to the period's own revenue. */
  trailingRevenueUsd?: number;
  /** Unrecovered losses in the period (chargebacks, unbilled provider overages, billing bugs). */
  lossEventsUsd?: number;
  /** Optional owner capital contribution (+) or draw (-) during the period. */
  reserveAdjustmentUsd?: number;
}

export interface MonthlyBooksReport {
  period: string;
  from: string;
  to: string;
  revenue_usd: number;
  provider_cost_usd: number;
  provider_breakdown_usd: Record<string, number>;
  fixed_cost_usd: number;
  gross_margin_usd: number;
  operating_net_usd: number;
  loss_events_usd: number;
  /** Effective operating loss counted against the monthly loss budget (max(0, -operating_net) + loss_events when net >= 0, or max(loss_events, -operating_net)). */
  loss_budget_burn_usd: number;
  loss_budget_monthly_usd: number;
  loss_budget_used_pct: number;
  loss_budget_status: LossBudgetStatus;
  opening_reserve_usd: number;
  reserve_adjustment_usd: number;
  closing_reserve_usd: number;
  reserve_target: ReserveTarget;
  reserve_coverage_ratio: number;
  reserve_shortfall_usd: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

/** Computes the target operating reserve from fixed-costs.yaml, reserve.yaml and the last twelve months' revenue. */
export function computeReserveTarget(fixedCosts: FixedCostsFile, policy: ReservePolicyFile, trailingRevenueUsd = 0): ReserveTarget {
  const monthlyFixed = Object.values(fixedCosts.monthly).reduce((sum, v) => sum + (Number.isFinite(v) ? v : 0), 0);
  const months = Math.max(0, policy.reserve.fixed_cost_months);
  const runway = monthlyFixed * months;
  const prepaid = Math.max(0, trailingRevenueUsd) * Math.max(0, policy.reserve.prepaid_obligation_share);
  const chargeback = Math.max(0, policy.reserve.chargeback_buffer_usd);
  const incident = Math.max(0, policy.reserve.incident_buffer_usd);
  return {
    monthly_fixed_usd: r2(monthlyFixed),
    fixed_cost_months: months,
    fixed_cost_runway_usd: r2(runway),
    prepaid_obligations_usd: r2(prepaid),
    chargeback_buffer_usd: r2(chargeback),
    incident_buffer_usd: r2(incident),
    target_usd: r2(runway + prepaid + chargeback + incident),
  };
}

/** Evaluates monthly loss burn against policy thresholds. */
export function classifyLossBudget(burnUsd: number, policy: ReservePolicyFile): { pct: number; status: LossBudgetStatus } {
  const budget = policy.loss_budget.monthly_usd;
  if (!(budget > 0)) return { pct: burnUsd > 0 ? 100 : 0, status: burnUsd > 0 ? "exceeded" : "ok" };
  const ratio = Math.max(0, burnUsd) / budget;
  const pct = r2(ratio * 100);
  if (ratio >= 1) return { pct, status: "exceeded" };
  if (ratio >= policy.loss_budget.critical_fraction) return { pct, status: "critical" };
  if (ratio >= policy.loss_budget.warn_fraction) return { pct, status: "warn" };
  return { pct, status: "ok" };
}

/** Compiles one monthly books report from operator metering, provider invoices, fixed costs, and reserve policy. */
export function compileMonthlyBooks(input: MonthlyBooksInput): MonthlyBooksReport {
  const totalRevMicros = input.metering.total_revenue_micros
    ?? Object.values(input.metering.skus ?? {}).reduce((sum, s) => sum + (s.revenue_micros ?? 0), 0);
  const revenueUsd = Math.max(0, totalRevMicros) / 1e6;
  const target = computeReserveTarget(input.fixedCosts, input.policy, input.trailingRevenueUsd ?? revenueUsd);

  const byProvider: Record<string, number> = {};
  let providerCostUsd = 0;
  for (const line of input.invoices) {
    if (!Number.isFinite(line.usd) || line.usd <= 0) continue;
    const p = line.provider.toLowerCase();
    byProvider[p] = r4((byProvider[p] ?? 0) + line.usd);
    providerCostUsd += line.usd;
  }

  const fixedCostUsd = target.monthly_fixed_usd;
  const lossEventsUsd = Math.max(0, input.lossEventsUsd ?? 0);
  const reserveAdjUsd = input.reserveAdjustmentUsd ?? 0;

  const grossMarginUsd = revenueUsd - providerCostUsd;
  const operatingNetUsd = grossMarginUsd - fixedCostUsd - lossEventsUsd;
  const lossBurnUsd = Math.max(lossEventsUsd, operatingNetUsd < 0 ? -operatingNetUsd : 0);
  const { pct, status } = classifyLossBudget(lossBurnUsd, input.policy);

  const closingReserveUsd = input.openingReserveUsd + operatingNetUsd + reserveAdjUsd;
  const coverage = target.target_usd > 0 ? closingReserveUsd / target.target_usd : 1;
  const shortfall = Math.max(0, target.target_usd - closingReserveUsd);

  return {
    period: input.period,
    from: input.metering.from,
    to: input.metering.to,
    revenue_usd: r2(revenueUsd),
    provider_cost_usd: r2(providerCostUsd),
    provider_breakdown_usd: Object.fromEntries(Object.entries(byProvider).map(([k, v]) => [k, r2(v)])),
    fixed_cost_usd: r2(fixedCostUsd),
    gross_margin_usd: r2(grossMarginUsd),
    operating_net_usd: r2(operatingNetUsd),
    loss_events_usd: r2(lossEventsUsd),
    loss_budget_burn_usd: r2(lossBurnUsd),
    loss_budget_monthly_usd: r2(input.policy.loss_budget.monthly_usd),
    loss_budget_used_pct: pct,
    loss_budget_status: status,
    opening_reserve_usd: r2(input.openingReserveUsd),
    reserve_adjustment_usd: r2(reserveAdjUsd),
    closing_reserve_usd: r2(closingReserveUsd),
    reserve_target: target,
    reserve_coverage_ratio: r4(coverage),
    reserve_shortfall_usd: r2(shortfall),
  };
}

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;

/** Renders a monthly books report as a Markdown section suitable for docs/books.md. */
export function renderBooksMarkdown(r: MonthlyBooksReport): string {
  const lines = [
    `### ${r.period} (${r.from.slice(0, 10)} to ${r.to.slice(0, 10)})`,
    "",
    "| Line | Amount |",
    "|---|---:|",
    `| Metered revenue | ${usd(r.revenue_usd)} |`,
    `| Metered provider costs | ${usd(-r.provider_cost_usd)} |`,
    `| Gross margin | ${usd(r.gross_margin_usd)} |`,
    `| Monthly fixed costs | ${usd(-r.fixed_cost_usd)} |`,
    `| Unrecovered loss events | ${usd(-r.loss_events_usd)} |`,
    `| **Operating net** | **${usd(r.operating_net_usd)}** |`,
    `| Loss budget burn (${r.loss_budget_used_pct.toFixed(1)}% of ${usd(r.loss_budget_monthly_usd)}) | ${usd(r.loss_budget_burn_usd)} (${r.loss_budget_status}) |`,
    `| Opening reserve | ${usd(r.opening_reserve_usd)} |`,
    ...(r.reserve_adjustment_usd !== 0 ? [`| Owner reserve adjustment | ${usd(r.reserve_adjustment_usd)} |`] : []),
    `| **Closing reserve** | **${usd(r.closing_reserve_usd)}** |`,
    `| Reserve target (${r.reserve_target.fixed_cost_months} mo fixed + prepaid work + buffers) | ${usd(r.reserve_target.target_usd)} (${(r.reserve_coverage_ratio * 100).toFixed(1)}% covered) |`,
  ];
  const providers = Object.entries(r.provider_breakdown_usd);
  if (providers.length) {
    lines.push("", `Provider breakdown: ${providers.map(([k, v]) => `${k} ${usd(v)}`).join(", ")}.`);
  }
  return lines.join("\n") + "\n";
}

/** Renders a concise review-log table row for docs/review-log.md. */
export function renderReviewLogRow(r: MonthlyBooksReport, opts: { date: string; reviewer: string; action: string }): string {
  return `| ${opts.date} | ${r.period} | ${opts.reviewer} | ${usd(r.operating_net_usd)} | ${r.loss_budget_used_pct.toFixed(1)}% (${r.loss_budget_status}) | ${(r.reserve_coverage_ratio * 100).toFixed(1)}% (${usd(r.closing_reserve_usd)} / ${usd(r.reserve_target.target_usd)}) | ${opts.action} |`;
}
