// The Account tab: audit log and account export.
import { $, errorText, when } from "./dom.js";
import { esc } from "./html.js";
import { client } from "./state.js";
import { onTab } from "./tabs.js";

/** @type {string | null} */
let auditBefore = null;
/** @param {boolean} reset */
async function loadAudit(reset) {
  if (reset) { auditBefore = null; $("auditRows").innerHTML = ""; }
  const r = await client().request("GET", `/v1/audit?limit=50${auditBefore ? `&before=${auditBefore}` : ""}`);
  $("auditRows").insertAdjacentHTML("beforeend", r.entries.map((/** @type {any} */ e) => `<tr><td>${esc(when(e.time))}</td><td><code>${esc(e.action)}</code></td><td>${esc(e.actor)}</td><td><code>${esc(e.detail == null ? "" : typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail))}</code></td></tr>`).join(""));
  if (reset && !r.entries.length) $("auditRows").innerHTML = `<tr><td colspan="4" class="muted">Nothing yet.</td></tr>`;
  auditBefore = r.next_before;
  $("auditMore").hidden = !auditBefore;
}
$("auditMore").onclick = () => loadAudit(false);
$("exportBtn").onclick = async () => {
  const msg = $("exportMsg");
  msg.textContent = "Exporting…";
  try {
    const data = await client().request("GET", "/v1/export");
    const slug = (data.account?.handle || data.account?.id || "account").replace(/[^A-Za-z0-9_-]/g, "_");
    const blob = new Blob([JSON.stringify(data, null, 2) + "\n"], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `subetha-export-${slug}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    msg.textContent = `Downloaded subetha-export-${slug}.json`;
  } catch (e) {
    msg.textContent = errorText(e);
  }
};

onTab("audit", () => loadAudit(true));
