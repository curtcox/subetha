// CLI: reconcile metered usage (GET /v1/operator/metering) against Cloudflare and Twilio invoices.
// Usage:
//   node --experimental-strip-types pricing/src/reconcile-cli.ts \
//     --metering metering.json \
//     --invoice cloudflare:cloudflare-invoice.csv \
//     --invoice twilio:twilio-invoice.json \
//     [--threshold 0.05] [--apply] [--allow-decrease] [--json]
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { generatePrices, type CostsFile } from "./generate.ts";
import {
  applyReconciliation, parseInvoiceCsv, reconcileInvoices, renderReconcileReport,
  type InvoiceLine, type MeteringSummary,
} from "./reconcile.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let meteringPath = "";
const invoiceSpecs: string[] = [];
let threshold = 0.05;
let apply = false;
let allowDecrease = false;
let asJson = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--metering") meteringPath = args[++i] ?? "";
  else if (a === "--invoice") invoiceSpecs.push(args[++i] ?? "");
  else if (a === "--threshold") threshold = Number(args[++i] ?? "0.05");
  else if (a === "--apply") apply = true;
  else if (a === "--allow-decrease") allowDecrease = true;
  else if (a === "--json") asJson = true;
  else if (a === "-h" || a === "--help") {
    console.log("Usage: reconcile-cli.ts --metering <file.json> --invoice <provider:file.(csv|json)> [...] [--threshold 0.05] [--apply] [--allow-decrease] [--json]");
    process.exit(0);
  }
}

if (!meteringPath || !invoiceSpecs.length) {
  console.error("error: --metering and at least one --invoice <provider:path> are required");
  process.exit(1);
}

const costsPath = join(root, "costs.yaml");
const costs = parse(readFileSync(costsPath, "utf8")) as CostsFile;
const table = generatePrices(costs);
const metering = JSON.parse(readFileSync(meteringPath, "utf8")) as MeteringSummary;

const invoices: InvoiceLine[] = [];
for (const spec of invoiceSpecs) {
  const sep = spec.indexOf(":");
  if (sep <= 0) throw new Error(`invalid --invoice "${spec}": expected provider:path`);
  const provider = spec.slice(0, sep).toLowerCase();
  const filePath = spec.slice(sep + 1);
  const raw = readFileSync(filePath, "utf8");
  if (filePath.toLowerCase().endsWith(".csv")) {
    invoices.push(...parseInvoiceCsv(raw, provider));
  } else {
    const parsed = JSON.parse(raw) as InvoiceLine[] | { lines?: InvoiceLine[]; usage_records?: { category?: string; price?: string | number }[] };
    if (Array.isArray(parsed)) {
      for (const l of parsed) invoices.push({ ...l, provider: l.provider ?? provider });
    } else if (Array.isArray(parsed.lines)) {
      for (const l of parsed.lines) invoices.push({ ...l, provider: l.provider ?? provider });
    } else if (Array.isArray(parsed.usage_records)) {
      // Direct Twilio Usage/Records JSON export compatibility.
      for (const u of parsed.usage_records) {
        const usd = Number(u.price ?? 0);
        if (u.category && u.category !== "totalprice" && Number.isFinite(usd) && usd > 0) {
          invoices.push({ provider, category: u.category, usd });
        }
      }
    }
  }
}

const result = reconcileInvoices(costs, table, metering, invoices, { threshold });
if (apply && result.adjustments.length) {
  const updated = applyReconciliation(costs, result, { allowDecrease });
  // Validate invariants before writing.
  generatePrices(updated);
  writeFileSync(costsPath, stringify(updated, { lineWidth: 120 }));
}
console.log(asJson ? JSON.stringify(result, null, 2) : renderReconcileReport(result));
if (apply) console.error("Updated pricing/costs.yaml — run `pnpm pricing` to regenerate prices.json and report.md.");
