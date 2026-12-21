// Node-only CLI loader for `--invoice provider:path.(csv|json)` flags shared by books-cli and reconcile-cli.
import { readFileSync } from "node:fs";
import { parseInvoiceCsv, type InvoiceLine } from "./reconcile.ts";

export function loadInvoiceSpecs(specs: readonly string[]): InvoiceLine[] {
  const invoices: InvoiceLine[] = [];
  for (const spec of specs) {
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
  return invoices;
}
