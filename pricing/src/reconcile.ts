// Provider invoice reconciliation (PRINCIPLES.md §4.1.7).
// Compares metered usage from GET /v1/operator/metering against actual Cloudflare and Twilio
// invoices, highlights gaps between modeled costs (pricing/costs.yaml) and billed provider spend,
// and computes suggested component adjustments.
import type { CostsFile, PriceTable } from "./generate.ts";

export interface SkuMetering {
  /** Number of billable units/events (or 0 when estimated from revenue_micros, e.g. rent). */
  events: number;
  /** Net metered customer revenue in micro-dollars (µ$). */
  revenue_micros: number;
}

export interface MeteringSummary {
  from: string;
  to: string;
  total_revenue_micros?: number;
  skus: Record<string, SkuMetering>;
}

export interface InvoiceLine {
  /** Provider name, e.g. "cloudflare" or "twilio". */
  provider: string;
  /** Raw invoice line item / category name (e.g. "Workers Requests", "sms-outbound"). */
  category: string;
  /** Optional explicit costs.yaml component key; inferred from category if omitted. */
  component?: string;
  /** Billed amount in USD for the reconciliation period. */
  usd: number;
  /** Set true for fixed monthly fees (covered by fixed-costs.yaml, not per-unit costs.yaml). */
  fixed?: boolean;
}

export interface ComponentGap {
  provider: string;
  component: string;
  modeled_usd: number;
  invoiced_usd: number;
  gap_usd: number;
  /** invoiced_usd / modeled_usd when modeled_usd > 0, else null. */
  ratio: number | null;
  /** True when |ratio - 1| >= threshold or invoiced_usd > 0 with modeled_usd === 0. */
  needs_adjustment: boolean;
}

export interface SkuAdjustment {
  sku: string;
  component: string;
  current_usd: number;
  suggested_usd: number;
  ratio: number;
}

export interface ReconcileOptions {
  /** Minimum relative drift to flag for adjustment (default 0.05 = 5%). */
  threshold?: number;
  /** Ignore noise below this absolute USD gap (default $0.01). */
  minGapUsd?: number;
}

export interface ReconcileResult {
  from: string;
  to: string;
  total_revenue_usd: number;
  total_modeled_usd: number;
  total_invoiced_usd: number;
  total_fixed_invoiced_usd: number;
  total_gap_usd: number;
  components: ComponentGap[];
  unmapped_lines: InvoiceLine[];
  adjustments: SkuAdjustment[];
}

/** Known provider for each costs.yaml component family. */
const COMPONENT_PROVIDER: Record<string, string> = {
  worker_request: "cloudflare",
  do_request: "cloudflare",
  do_duration: "cloudflare",
  do_storage: "cloudflare",
  do_rows_written: "cloudflare",
  do_rows_read: "cloudflare",
  queue_ops: "cloudflare",
  d1_read: "cloudflare",
  d1_write: "cloudflare",
  d1_storage: "cloudflare",
  r2_storage: "cloudflare",
  r2_class_a: "cloudflare",
  r2_class_b: "cloudflare",
  kv_read: "cloudflare",
  kv_write: "cloudflare",
  analytics: "cloudflare",
  images_transform: "cloudflare",
  email_worker: "cloudflare",
  cpu: "cloudflare",
  parse_cpu: "cloudflare",
  subrequest_cpu: "cloudflare",
  egress_overhead: "cloudflare",
  container_time: "cloudflare",
  twilio: "twilio",
  carrier_fee: "twilio",
  meta_fee: "twilio",
  tts: "twilio",
  twilio_legs: "twilio",
  conference: "twilio",
};

/** Maps common Cloudflare and Twilio invoice line descriptions to costs.yaml components. */
const CATEGORY_RULES: { provider: string; match: RegExp; component: string | "fixed" }[] = [
  // Cloudflare fixed / subscription lines
  { provider: "cloudflare", match: /\b(workers paid|base plan|subscription|domain|registrar)\b/i, component: "fixed" },
  // Cloudflare metered lines
  { provider: "cloudflare", match: /\bworkers?\b.*\brequests?\b/i, component: "worker_request" },
  { provider: "cloudflare", match: /\bworkers?\b.*\b(cpu|duration)\b/i, component: "cpu" },
  { provider: "cloudflare", match: /\bdurable objects?\b.*\brequests?\b/i, component: "do_request" },
  { provider: "cloudflare", match: /\bdurable objects?\b.*\b(duration|gb-?s)\b/i, component: "do_duration" },
  { provider: "cloudflare", match: /\bdurable objects?\b.*\brows?\s*written\b/i, component: "do_rows_written" },
  { provider: "cloudflare", match: /\bdurable objects?\b.*\brows?\s*read\b/i, component: "do_rows_read" },
  { provider: "cloudflare", match: /\bdurable objects?\b.*\bstorage\b/i, component: "do_storage" },
  { provider: "cloudflare", match: /\bqueues?\b/i, component: "queue_ops" },
  { provider: "cloudflare", match: /\bd1\b.*\b(read|rows?\s*read)\b/i, component: "d1_read" },
  { provider: "cloudflare", match: /\bd1\b.*\b(write|rows?\s*written)\b/i, component: "d1_write" },
  { provider: "cloudflare", match: /\bd1\b.*\bstorage\b/i, component: "d1_storage" },
  { provider: "cloudflare", match: /\br2\b.*\bclass\s*a\b/i, component: "r2_class_a" },
  { provider: "cloudflare", match: /\br2\b.*\bclass\s*b\b/i, component: "r2_class_b" },
  { provider: "cloudflare", match: /\br2\b.*\bstorage\b/i, component: "r2_storage" },
  { provider: "cloudflare", match: /\bkv\b.*\bread/i, component: "kv_read" },
  { provider: "cloudflare", match: /\bkv\b.*\bwrite/i, component: "kv_write" },
  { provider: "cloudflare", match: /\banalytics\b/i, component: "analytics" },
  { provider: "cloudflare", match: /\bimages?\b/i, component: "images_transform" },
  { provider: "cloudflare", match: /\bcontainers?\b/i, component: "container_time" },
  // Twilio fixed / monthly fees
  { provider: "twilio", match: /^(phonenumbers|a2p|10dlc|campaign|brand|shortcodes?)/i, component: "fixed" },
  { provider: "twilio", match: /\b(phone\s*numbers?|10dlc|campaign|brand\s*registration)\b/i, component: "fixed" },
  // Twilio metered lines
  { provider: "twilio", match: /\b(carrier|surcharge|a2p\s*fee|sms-messages-carrierfees)\b/i, component: "carrier_fee" },
  { provider: "twilio", match: /\b(whatsapp.*meta|meta\s*fee|conversation\s*fee)\b/i, component: "meta_fee" },
  { provider: "twilio", match: /\b(conference)\b/i, component: "conference" },
  { provider: "twilio", match: /\b(tts|polly|text-to-speech|say)\b/i, component: "tts" },
  { provider: "twilio", match: /\b(sms|mms|voice|calls|whatsapp|messaging|programmable\s*voice)\b/i, component: "twilio" },
];

export function mapInvoiceLine(line: InvoiceLine, knownComponents: Set<string>): { component: string | null; fixed: boolean } {
  if (line.fixed) return { component: null, fixed: true };
  if (line.component) {
    if (line.component === "fixed") return { component: null, fixed: true };
    if (knownComponents.has(line.component)) return { component: line.component, fixed: false };
  }
  const cat = line.category.trim();
  if (knownComponents.has(cat)) return { component: cat, fixed: false };
  const prov = line.provider.toLowerCase();
  for (const r of CATEGORY_RULES) {
    if (r.provider === prov && r.match.test(cat)) {
      if (r.component === "fixed") return { component: null, fixed: true };
      return { component: r.component, fixed: false };
    }
  }
  return { component: null, fixed: false };
}

/** Parse a simple CSV invoice export (header row + description/category and amount/cost/price/usd columns). */
export function parseInvoiceCsv(csv: string, provider: string): InvoiceLine[] {
  const rows = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rows.length < 2) return [];
  const splitRow = (row: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < row.length; i++) {
      const ch = row[i]!;
      if (ch === '"') {
        if (inQuotes && row[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const header = splitRow(rows[0]!).map((h) => h.toLowerCase());
  const catIdx = header.findIndex((h) => /^(category|description|item|line_item|product|service|usage_category)$/.test(h));
  const compIdx = header.findIndex((h) => h === "component");
  const usdIdx = header.findIndex((h) => /^(usd|amount|cost|price|total|total_usd|amount_usd|net_amount)$/.test(h));
  const fixedIdx = header.findIndex((h) => h === "fixed");
  if (catIdx < 0 || usdIdx < 0) throw new Error(`invoice CSV for ${provider} must have category/description and usd/amount/price columns`);
  const lines: InvoiceLine[] = [];
  for (let i = 1; i < rows.length; i++) {
    const cols = splitRow(rows[i]!);
    const category = cols[catIdx] ?? "";
    const rawUsd = (cols[usdIdx] ?? "").replace(/[$,\s]/g, "");
    const usd = Number(rawUsd);
    if (!category || !Number.isFinite(usd) || usd === 0) continue;
    const component = compIdx >= 0 && cols[compIdx] ? cols[compIdx] : undefined;
    const fixed = fixedIdx >= 0 && /^(true|1|yes)$/i.test(cols[fixedIdx] ?? "");
    lines.push({ provider: provider.toLowerCase(), category, ...(component ? { component } : {}), usd, ...(fixed ? { fixed: true } : {}) });
  }
  return lines;
}

/**
 * Reconcile metered ledger usage against provider invoices, returning component-level gaps and
 * suggested `costs.yaml` component adjustments.
 */
export function reconcileInvoices(
  costs: CostsFile,
  table: PriceTable,
  metering: MeteringSummary,
  invoices: InvoiceLine[],
  opts: ReconcileOptions = {},
): ReconcileResult {
  const threshold = opts.threshold ?? 0.05;
  const minGapUsd = opts.minGapUsd ?? 0.01;
  const knownComponents = new Set<string>();
  for (const sku of Object.values(costs.skus)) {
    for (const c of Object.keys(sku.components)) knownComponents.add(c);
  }

  // 1. Modeled provider cost per component from metered SKU volume.
  const modeledByComp = new Map<string, number>();
  let totalRevenueMicros = 0;
  for (const [skuId, usage] of Object.entries(metering.skus)) {
    totalRevenueMicros += Math.max(0, usage.revenue_micros);
    const skuDef = costs.skus[skuId];
    const skuPrice = table.skus[skuId];
    if (!skuDef || !skuPrice) continue;
    // Prefer explicit event count; for rent or aggregate rows without events, estimate units from standard price.
    const stdPriceMicros = (skuPrice.price_nanos.standard ?? 0) / 1000;
    const units = usage.events > 0 ? usage.events : (stdPriceMicros > 0 ? usage.revenue_micros / stdPriceMicros : 0);
    if (!(units > 0)) continue;
    for (const [comp, unitCostUsd] of Object.entries(skuDef.components)) {
      modeledByComp.set(comp, (modeledByComp.get(comp) ?? 0) + units * unitCostUsd);
    }
  }

  // 2. Actual invoiced cost per component.
  const invoicedByComp = new Map<string, { provider: string; usd: number }>();
  const unmappedLines: InvoiceLine[] = [];
  let totalFixedUsd = 0;
  for (const line of invoices) {
    if (!Number.isFinite(line.usd) || line.usd <= 0) continue;
    const mapped = mapInvoiceLine(line, knownComponents);
    if (mapped.fixed) {
      totalFixedUsd += line.usd;
      continue;
    }
    if (!mapped.component) {
      unmappedLines.push(line);
      continue;
    }
    const prev = invoicedByComp.get(mapped.component);
    invoicedByComp.set(mapped.component, {
      provider: prev?.provider ?? line.provider.toLowerCase(),
      usd: (prev?.usd ?? 0) + line.usd,
    });
  }

  // 3. Compare modeled vs invoiced per component for every component touched by invoices or metered usage.
  const invoicedProviders = new Set(invoices.map((l) => l.provider.toLowerCase()));
  const allComps = new Set<string>([...invoicedByComp.keys()]);
  for (const comp of modeledByComp.keys()) {
    const prov = COMPONENT_PROVIDER[comp];
    if (prov && invoicedProviders.has(prov)) allComps.add(comp);
  }

  const components: ComponentGap[] = [];
  let totalModeledUsd = 0;
  let totalInvoicedUsd = 0;
  const ratioByComp = new Map<string, number>();

  for (const comp of [...allComps].sort()) {
    const modeled = modeledByComp.get(comp) ?? 0;
    const inv = invoicedByComp.get(comp);
    const invoiced = inv?.usd ?? 0;
    const provider = inv?.provider ?? COMPONENT_PROVIDER[comp] ?? "other";
    const gap = invoiced - modeled;
    const ratio = modeled > 0 ? invoiced / modeled : null;
    const significantGap = Math.abs(gap) >= minGapUsd;
    const needsAdjustment = significantGap && (ratio === null ? invoiced > 0 : Math.abs(ratio - 1) >= threshold);
    totalModeledUsd += modeled;
    totalInvoicedUsd += invoiced;
    components.push({
      provider,
      component: comp,
      modeled_usd: roundUsd(modeled),
      invoiced_usd: roundUsd(invoiced),
      gap_usd: roundUsd(gap),
      ratio: ratio === null ? null : Math.round(ratio * 10000) / 10000,
      needs_adjustment: needsAdjustment,
    });
    if (needsAdjustment && ratio !== null && ratio > 0) ratioByComp.set(comp, ratio);
  }

  // 4. Propose per-SKU component updates for drifted components (never lower below 0; round up slightly).
  const adjustments: SkuAdjustment[] = [];
  for (const [skuId, sku] of Object.entries(costs.skus)) {
    for (const [comp, currentUsd] of Object.entries(sku.components)) {
      const ratio = ratioByComp.get(comp);
      if (ratio === undefined || !(currentUsd > 0)) continue;
      const suggestedUsd = roundComponentUsd(currentUsd * ratio);
      if (suggestedUsd !== currentUsd) {
        adjustments.push({ sku: skuId, component: comp, current_usd: currentUsd, suggested_usd: suggestedUsd, ratio: Math.round(ratio * 10000) / 10000 });
      }
    }
  }

  return {
    from: metering.from,
    to: metering.to,
    total_revenue_usd: roundUsd((metering.total_revenue_micros ?? totalRevenueMicros) / 1e6),
    total_modeled_usd: roundUsd(totalModeledUsd),
    total_invoiced_usd: roundUsd(totalInvoicedUsd),
    total_fixed_invoiced_usd: roundUsd(totalFixedUsd),
    total_gap_usd: roundUsd(totalInvoicedUsd - totalModeledUsd),
    components,
    unmapped_lines: unmappedLines,
    adjustments,
  };
}

/** Returns a cloned CostsFile with suggested reconciliation adjustments applied (only upward by default unless allowDecrease is true). */
export function applyReconciliation(costs: CostsFile, result: ReconcileResult, opts: { allowDecrease?: boolean } = {}): CostsFile {
  const next = structuredClone(costs);
  const allowDecrease = opts.allowDecrease ?? false;
  for (const adj of result.adjustments) {
    const sku = next.skus[adj.sku];
    if (!sku || sku.components[adj.component] === undefined) continue;
    if (!allowDecrease && adj.suggested_usd < adj.current_usd) continue;
    sku.components[adj.component] = adj.suggested_usd;
  }
  return next;
}

export function renderReconcileReport(result: ReconcileResult): string {
  const lines: string[] = [
    "# Invoice reconciliation report",
    "",
    `Period: \`${result.from}\` → \`${result.to}\``,
    "",
    `- Metered revenue: $${result.total_revenue_usd.toFixed(4)}`,
    `- Modeled provider cost: $${result.total_modeled_usd.toFixed(4)}`,
    `- Invoiced metered provider cost: $${result.total_invoiced_usd.toFixed(4)}`,
    `- Invoiced fixed fees (check \`pricing/fixed-costs.yaml\`): $${result.total_fixed_invoiced_usd.toFixed(4)}`,
    `- Net gap (invoiced − modeled): $${result.total_gap_usd.toFixed(4)}`,
    "",
    "## Component comparison",
    "",
    "| Provider | Component | Modeled USD | Invoiced USD | Gap USD | Ratio | Action |",
    "|---|---|---:|---:|---:|---:|---|",
  ];
  for (const c of result.components) {
    const r = c.ratio === null ? "n/a" : `${c.ratio.toFixed(2)}×`;
    lines.push(`| ${c.provider} | \`${c.component}\` | $${c.modeled_usd.toFixed(4)} | $${c.invoiced_usd.toFixed(4)} | $${c.gap_usd.toFixed(4)} | ${r} | ${c.needs_adjustment ? "adjust" : "ok"} |`);
  }
  if (result.adjustments.length) {
    lines.push("", "## Suggested `pricing/costs.yaml` adjustments", "", "| SKU | Component | Current USD | Suggested USD | Ratio |", "|---|---|---:|---:|---:|");
    for (const a of result.adjustments) {
      lines.push(`| \`${a.sku}\` | \`${a.component}\` | ${a.current_usd} | ${a.suggested_usd} | ${a.ratio.toFixed(2)}× |`);
    }
  }
  if (result.unmapped_lines.length) {
    lines.push("", "## Unmapped invoice lines", "");
    for (const u of result.unmapped_lines) lines.push(`- ${u.provider}: \`${u.category}\` ($${u.usd.toFixed(4)})`);
  }
  lines.push("");
  return lines.join("\n");
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function roundComponentUsd(n: number): number {
  if (!(n > 0)) return 0;
  // Keep 4 significant digits, rounding up so costs are never understated.
  const mag = 10 ** Math.floor(Math.log10(n));
  const step = mag / 1000;
  return Number((Math.ceil(n / step) * step).toPrecision(6));
}
