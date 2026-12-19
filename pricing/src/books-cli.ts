// CLI: compile monthly published books, loss-budget status, and review-log row.
// Usage:
//   node --experimental-strip-types pricing/src/books-cli.ts \
//     --period 2026-12 \
//     --metering metering.json \
//     [--invoice cloudflare:cloudflare.csv] \
//     [--opening-reserve 500] [--trailing-revenue 1200] [--losses 0] [--reserve-adjustment 0] \
//     [--reviewer curt] [--action "No price changes"] [--json]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { FixedCostsFile } from "./generate.ts";
import { parseInvoiceCsv, type InvoiceLine, type MeteringSummary } from "./reconcile.ts";
import { compileMonthlyBooks, renderBooksMarkdown, renderReviewLogRow, type ReservePolicyFile } from "./books.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let period = "";
let meteringPath = "";
const invoiceSpecs: string[] = [];
let openingReserveUsd = 0;
let trailingRevenueUsd: number | undefined;
let lossEventsUsd = 0;
let reserveAdjustmentUsd = 0;
let reviewer = "owner";
let action = "Reviewed";
let asJson = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === "--period") period = args[++i] ?? "";
  else if (a === "--metering") meteringPath = args[++i] ?? "";
  else if (a === "--invoice") invoiceSpecs.push(args[++i] ?? "");
  else if (a === "--opening-reserve") openingReserveUsd = Number(args[++i] ?? "0");
  else if (a === "--trailing-revenue") trailingRevenueUsd = Number(args[++i] ?? "0");
  else if (a === "--losses") lossEventsUsd = Number(args[++i] ?? "0");
  else if (a === "--reserve-adjustment") reserveAdjustmentUsd = Number(args[++i] ?? "0");
  else if (a === "--reviewer") reviewer = args[++i] ?? "owner";
  else if (a === "--action") action = args[++i] ?? "Reviewed";
  else if (a === "--json") asJson = true;
  else if (a === "-h" || a === "--help") {
    console.log("Usage: books-cli.ts --period YYYY-MM --metering <file.json> [--invoice <provider:file.(csv|json)> ...] [--opening-reserve USD] [--trailing-revenue USD] [--losses USD] [--reserve-adjustment USD] [--reviewer NAME] [--action TEXT] [--json]");
    process.exit(0);
  }
}

if (!period || !meteringPath) {
  console.error("error: --period YYYY-MM and --metering <file.json> are required");
  process.exit(1);
}

const fixedCosts = parse(readFileSync(join(root, "fixed-costs.yaml"), "utf8")) as FixedCostsFile;
const policy = parse(readFileSync(join(root, "reserve.yaml"), "utf8")) as ReservePolicyFile;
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
    const parsed = JSON.parse(raw) as InvoiceLine[] | { lines?: InvoiceLine[] };
    const list = Array.isArray(parsed) ? parsed : (parsed.lines ?? []);
    for (const l of list) invoices.push({ ...l, provider: l.provider ?? provider });
  }
}

const report = compileMonthlyBooks({
  period,
  metering,
  invoices,
  fixedCosts,
  policy,
  openingReserveUsd,
  ...(trailingRevenueUsd !== undefined ? { trailingRevenueUsd } : {}),
  lossEventsUsd,
  reserveAdjustmentUsd,
});

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(renderBooksMarkdown(report));
  console.log("Review log row:");
  console.log(renderReviewLogRow(report, { date: new Date().toISOString().slice(0, 10), reviewer, action }));
}
