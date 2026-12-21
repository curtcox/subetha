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
  applyReconciliation, reconcileInvoices, renderReconcileReport,
  type MeteringSummary,
} from "./reconcile.ts";
import { loadInvoiceSpecs } from "./invoice-io.ts";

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

const invoices = loadInvoiceSpecs(invoiceSpecs);

const result = reconcileInvoices(costs, table, metering, invoices, { threshold });
if (apply && result.adjustments.length) {
  const updated = applyReconciliation(costs, result, { allowDecrease });
  // Validate invariants before writing.
  generatePrices(updated);
  writeFileSync(costsPath, stringify(updated, { lineWidth: 120 }));
}
console.log(asJson ? JSON.stringify(result, null, 2) : renderReconcileReport(result));
if (apply) console.error("Updated pricing/costs.yaml — run `pnpm pricing` to regenerate prices.json and report.md.");
