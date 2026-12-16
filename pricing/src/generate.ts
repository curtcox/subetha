// Price generation (PLAN §8). Pure functions: costs in, price table out, invariants checked.

export interface CostsFile {
  version: number;
  operator: string;
  platform: string;
  policy: { markup: number; min_margin: number; max_margin?: number; kept_factor?: number; currency: string };
  tiers: { id: string; min_topups_usd: number; markup_factor: number }[];
  topup: { min_usd: number; max_usd: number; fee_percent: number; fee_fixed_usd: number; stripe_worst_percent: number; stripe_worst_fixed_usd: number };
  skus: Record<string, {
    description: string;
    unit: string;
    charge: "action" | "rent";
    transports?: string[];
    markup?: number;
    components: Record<string, number>;
    floor_usd: number;
    /** Optional documented justification when kept-revenue margin exceeds policy.max_margin (PRINCIPLES.md §4.2.2). */
    ceiling_reason?: string;
  }>;
}

export interface FixedCostsFile {
  monthly: Record<string, number>;
  assumptions: { avg_topup_usd: number; deliveries_per_publish: number };
}

export interface SkuPrice {
  description: string;
  unit: string;
  charge: "action" | "rent";
  transports: string[];
  cost_nanos: number;
  /** Each cost component (pricing/costs.yaml) in nano-dollars, rounded up. */
  components_nanos: Record<string, number>;
  /** Price in nano-dollars, per tier. Action SKUs are whole micro-dollars (multiples of 1000). */
  price_nanos: Record<string, number>;
  margin: Record<string, number>;
  /** Markup before the tier factor, and the floor, so live-priced SKUs can be re-derived (rule 5). */
  markup: number;
  floor_nanos: number;
}

export interface PriceTable {
  version: number;
  operator: string;
  platform: string;
  generated_from: string;
  currency: string;
  min_margin: number;
  /** Fraction of customer spend kept after platform/payment fees (PRINCIPLES.md §4.2.1). */
  kept_factor: number;
  tiers: { id: string; min_topups_usd: number; markup_factor: number }[];
  topup: { min_usd_micros: number; max_usd_micros: number; fee_percent: number; fee_fixed_usd_micros: number };
  skus: Record<string, SkuPrice>;
}

export class PricingInvariantError extends Error {
  readonly violations: string[];
  constructor(violations: string[]) {
    super("pricing invariants violated:\n  " + violations.join("\n  "));
    this.violations = violations;
  }
}

/** Convert USD to integer nano-dollars, rounding up so costs are never under-stated. */
export const usdToNanosCeil = (usd: number) => Math.ceil(Math.round(usd * 1e9 * 1000) / 1000);

/**
 * A SKU's price for a tier, in nano-dollars: cost, markup and floor. A volume discount stops at the
 * lowest price that keeps `minMargin` of kept revenue (PLAN §8, rule 7); the undiscounted price has
 * no such help, so a cost model that breaks the floor still fails.
 */
export function tierPriceNanos(sku: { cost: number; markup: number; floor: number; action: boolean }, markupFactor: number, minMargin: number, keptFactor: number): number {
  const round = (n: number) => (sku.action ? Math.ceil(n / 1000) * 1000 : Math.ceil(n));
  const p = round(sku.cost * (1 + sku.markup * markupFactor) + sku.floor);
  if (markupFactor >= 1) return p;
  const undiscounted = round(sku.cost * (1 + sku.markup) + sku.floor);
  const lowest = round(sku.cost / (keptFactor * (1 - minMargin)));
  return Math.max(p, Math.min(lowest, undiscounted));
}

export function generatePrices(costs: CostsFile, source = "pricing/costs.yaml"): PriceTable {
  const violations: string[] = [];
  const skus: Record<string, SkuPrice> = {};
  const { min_margin } = costs.policy;
  const keptFactor = costs.policy.kept_factor ?? 1;
  const operator = typeof costs.operator === "string" ? costs.operator.trim() : "";
  const platform = typeof costs.platform === "string" ? costs.platform.trim() : "";
  if (!operator) violations.push("operator label must be a non-empty string");
  if (!platform) violations.push("platform label must be a non-empty string");
  if (!(min_margin > 0 && min_margin < 1)) violations.push(`policy.min_margin must be in (0,1), got ${min_margin}`);
  if (!(keptFactor > 0 && keptFactor <= 1)) violations.push(`policy.kept_factor must be in (0,1], got ${keptFactor}`);

  for (const [id, sku] of Object.entries(costs.skus)) {
    const costUsd = Object.values(sku.components).reduce((a, b) => a + b, 0);
    const cost = usdToNanosCeil(costUsd);
    if (cost <= 0 && sku.charge === "action") violations.push(`${id}: cost must be positive`);
    if (!(sku.floor_usd > 0)) violations.push(`${id}: floor_usd must be positive`);
    for (const [k, v] of Object.entries(sku.components)) if (!(v >= 0)) violations.push(`${id}.${k}: negative component`);
    const markup = sku.markup ?? costs.policy.markup;
    const price_nanos: Record<string, number> = {};
    const margin: Record<string, number> = {};
    for (const tier of costs.tiers) {
      const p = tierPriceNanos({ cost, markup, floor: usdToNanosCeil(sku.floor_usd), action: sku.charge === "action" }, tier.markup_factor, min_margin, keptFactor);
      price_nanos[tier.id] = p;
      const kept = keptFactor * p;
      const m = kept > 0 ? (kept - cost) / kept : -1;
      margin[tier.id] = Math.round(m * 10000) / 10000;
      if (!(kept > cost)) violations.push(`${id}@${tier.id}: kept revenue ${kept} ≤ cost ${cost}`);
      if (m < min_margin) violations.push(`${id}@${tier.id}: margin ${(m * 100).toFixed(2)}% < ${(min_margin * 100).toFixed(0)}%`);
    }
    // Tiers must be monotone: a bigger tier never pays more.
    const ps = costs.tiers.map((t) => price_nanos[t.id]!);
    for (let i = 1; i < ps.length; i++) if (ps[i]! > ps[i - 1]!) violations.push(`${id}: tier ${costs.tiers[i]!.id} is more expensive than ${costs.tiers[i - 1]!.id}`);
    const components_nanos = Object.fromEntries(Object.entries(sku.components).map(([k, v]) => [k, usdToNanosCeil(v)]));
    skus[id] = { description: sku.description, unit: sku.unit, charge: sku.charge, transports: sku.transports ?? [], cost_nanos: cost, components_nanos, price_nanos, margin, markup, floor_nanos: usdToNanosCeil(sku.floor_usd) };
  }

  // Every transport that can be metered maps to exactly one delivery SKU.
  const seen = new Map<string, string>();
  for (const [id, s] of Object.entries(skus)) for (const t of s.transports) {
    if (seen.has(t)) violations.push(`transport ${t} is mapped by both ${seen.get(t)} and ${id}`);
    seen.set(t, id);
  }

  // Top-up fee must cover Stripe's worst case at every amount in range.
  const t = costs.topup;
  for (const amount of [t.min_usd, (t.min_usd + t.max_usd) / 2, t.max_usd]) {
    const fee = (amount * t.fee_percent) / 100 + t.fee_fixed_usd;
    const stripe = (amount * t.stripe_worst_percent) / 100 + t.stripe_worst_fixed_usd;
    if (fee < stripe) violations.push(`topup fee $${fee.toFixed(4)} < Stripe worst case $${stripe.toFixed(4)} at $${amount}`);
  }
  if (t.fee_percent < t.stripe_worst_percent) violations.push("topup.fee_percent must be ≥ stripe_worst_percent");
  if (t.fee_fixed_usd < t.stripe_worst_fixed_usd) violations.push("topup.fee_fixed_usd must be ≥ stripe_worst_fixed_usd");

  // Tiers sorted, starting at 0.
  if (costs.tiers[0]?.min_topups_usd !== 0) violations.push("first tier must start at 0");
  for (let i = 1; i < costs.tiers.length; i++) if (costs.tiers[i]!.min_topups_usd <= costs.tiers[i - 1]!.min_topups_usd) violations.push("tiers must be sorted by min_topups_usd");

  if (violations.length) throw new PricingInvariantError(violations);
  return {
    version: costs.version,
    operator,
    platform,
    generated_from: source,
    currency: costs.policy.currency,
    min_margin,
    kept_factor: keptFactor,
    tiers: costs.tiers.map(({ id, min_topups_usd, markup_factor }) => ({ id, min_topups_usd, markup_factor })),
    topup: {
      min_usd_micros: Math.round(t.min_usd * 1e6),
      max_usd_micros: Math.round(t.max_usd * 1e6),
      fee_percent: t.fee_percent,
      fee_fixed_usd_micros: Math.round(t.fee_fixed_usd * 1e6),
    },
    skus,
  };
}

export const DEFAULT_MAX_MARGIN = 0.5;
export const DEFAULT_KEPT_FACTOR = 0.92;

export interface CeilingWarning {
  sku: string;
  tier: string;
  keptMargin: number;
  grossMargin: number;
  maxMargin: number;
}

/**
 * Returns every SKU-tier pair whose kept-revenue margin `(k·p − cost)/(k·p)` exceeds `max_margin`
 * (default 50%, k = 0.92; PRINCIPLES.md §4.2.2) without a `ceiling_reason` in `costs.yaml`.
 */
export function ceilingWarnings(table: PriceTable, costs?: Pick<CostsFile, "policy" | "skus">): CeilingWarning[] {
  const maxMargin = costs?.policy.max_margin ?? DEFAULT_MAX_MARGIN;
  const k = costs?.policy.kept_factor ?? DEFAULT_KEPT_FACTOR;
  const out: CeilingWarning[] = [];
  for (const [id, s] of Object.entries(table.skus)) {
    const reason = costs?.skus[id]?.ceiling_reason?.trim();
    if (reason) continue;
    for (const tier of table.tiers) {
      const p = s.price_nanos[tier.id]!;
      const kept = k * p;
      const keptMargin = kept > 0 ? (kept - s.cost_nanos) / kept : -1;
      if (keptMargin > maxMargin) {
        out.push({ sku: id, tier: tier.id, keptMargin, grossMargin: s.margin[tier.id]!, maxMargin });
      }
    }
  }
  return out;
}

const fmtUsd = (nanos: number) => {
  const usd = nanos / 1e9;
  return usd >= 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(9).replace(/0+$/, "")}`;
};

export function renderReport(table: PriceTable, fixed: FixedCostsFile, costs?: Pick<CostsFile, "policy" | "skus">): string {
  const tiers = table.tiers.map((t) => t.id);
  const lines: string[] = [];
  lines.push("# SubEtha pricing invariant report", "");
  lines.push(`Operator: \`${table.operator}\` · Platform: \`${table.platform}\`.`, "");
  lines.push(`Generated from \`${table.generated_from}\`. Every SKU at every tier must have a margin ≥ ${(table.min_margin * 100).toFixed(0)}% — this report only exists if that held. Margins are measured on kept revenue: ${(table.kept_factor * 100).toFixed(0)}% of the price, after refunds and disputes (PRINCIPLES.md §4.2).`, "");
  lines.push(`| SKU | Unit | Cost | ${tiers.map((t) => `Price (${t})`).join(" | ")} | ${tiers.map((t) => `Margin (${t})`).join(" | ")} |`);
  lines.push(`|---|---|---:|${tiers.map(() => "---:").join("|")}|${tiers.map(() => "---:").join("|")}|`);
  for (const [id, s] of Object.entries(table.skus)) {
    lines.push(`| \`${id}\` | ${s.unit} | ${fmtUsd(s.cost_nanos)} | ${tiers.map((t) => fmtUsd(s.price_nanos[t]!)).join(" | ")} | ${tiers.map((t) => `${(s.margin[t]! * 100).toFixed(1)}%`).join(" | ")} |`);
  }
  // Every SKU over the ceiling, with its reason and plan (PRINCIPLES.md §4.2.2).
  const maxMargin = costs?.policy.max_margin ?? DEFAULT_MAX_MARGIN;
  const over = Object.entries(table.skus).filter(([, s]) => Object.values(s.margin).some((m) => m > maxMargin));
  if (over.length) {
    const byReason = new Map<string, string[]>();
    for (const [id, s] of over) {
      const reason = costs?.skus[id]?.ceiling_reason?.trim() || "No reason given.";
      byReason.set(reason, [...(byReason.get(reason) ?? []), `\`${id}\` (${(Math.max(...Object.values(s.margin)) * 100).toFixed(1)}%)`]);
    }
    lines.push("", `## SKUs above the ${(maxMargin * 100).toFixed(0)}% ceiling`, "", "With the highest margin of any tier.", "");
    for (const [reason, ids] of byReason) lines.push(`- **${reason}** ${ids.join(", ")}.`);
  }
  lines.push("", "Edge transports (BLE, audio, QR, LAN) never touch the relay and are free.", "");
  const monthly = Object.values(fixed.monthly).reduce((a, b) => a + b, 0);
  lines.push("## Fixed costs and break-even", "");
  lines.push(`| Item | USD / month |`, `|---|---:|`);
  for (const [k, v] of Object.entries(fixed.monthly)) lines.push(`| ${k} | $${v.toFixed(2)} |`);
  lines.push(`| **Total** | **$${monthly.toFixed(2)}** |`, "");
  const pub = table.skus.publish!, live = table.skus.deliver_live!;
  const unitMargin = (pub.price_nanos.standard! - pub.cost_nanos + fixed.assumptions.deliveries_per_publish * (live.price_nanos.standard! - live.cost_nanos)) / 1e9;
  // Money moved to tally (tally.devicebasedauth.org): tally adds card processing at cost (T3)
  // and may add its own top-up fee (T27). subetha.us keeps neither, so usage covers fixed costs.
  lines.push("- subetha.us charges no top-up fee: tally adds card processing at cost (tally T3), may add its own fee towards fixed costs (tally T27), and keeps the money. `topup` in prices.json only prices card payments made before the move, for their receipts.");
  lines.push(`- Margin per published message with ${fixed.assumptions.deliveries_per_publish} live deliveries: $${unitMargin.toFixed(7)}; break-even on messages alone: **${Math.ceil(monthly / unitMargin).toLocaleString("en-US")} messages / month**.`);
  lines.push("- Profit = Σ(volume × unit margin) − fixed costs, so it only rises with volume.", "");
  return lines.join("\n");
}
