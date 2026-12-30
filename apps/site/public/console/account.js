// The Account tab: handles, audit log and account export.
import { $, errorText, usd, when } from "./dom.js";
import { esc } from "./html.js";
import { renderMoveHandles } from "./move.js";
import { client, showBalance, state } from "./state.js";
import { onTab } from "./tabs.js";

function renderHandles() {
  if (!state.me) return;
  const primary = state.me.handle;
  /** @type {string[]} */
  const others = state.me.other_handles ?? [];
  const items = [
    ...(primary ? [`<li><code>@${esc(primary)}</code> <span class="muted">(primary)</span></li>`] : []),
    ...others.map((h) => `<li><code>@${esc(h)}</code></li>`),
  ];
  $("handleRows").innerHTML = items.join("") || `<li class="muted">No handles yet.</li>`;
}

$("claimHandleInput").oninput = () => { $("claimHandleBtn").hidden = true; };
$("handleClaimForm").onsubmit = async (/** @type {SubmitEvent} */ ev) => {
  ev.preventDefault();
  const handle = $("claimHandleInput").value.trim().replace(/^@/, "").toLowerCase();
  const msg = $("claimHandleMsg"), claim = $("claimHandleBtn");
  claim.hidden = true;
  try {
    const q = await client().handleQuote(handle);
    if (q.owned) { msg.textContent = `@${q.handle} is already yours.`; return; }
    if (!q.available) { msg.textContent = `@${q.handle} is unavailable (taken, reserved, or you already hold five additional handles).`; return; }
    msg.textContent = `@${q.handle} is available for ${usd(q.price_usd_micros)}, once. A handle can't be renamed once claimed.`;
    claim.hidden = false;
    claim.textContent = `Claim @${q.handle} for ${usd(q.price_usd_micros)}`;
    claim.onclick = async () => {
      claim.disabled = true;
      try {
        const r = await client().claimHandle(q.handle);
        state.me = await client().account();
        showBalance(state.me);
        renderHandles();
        renderMoveHandles();
        msg.textContent = `@${r.handle} is yours${r.charged_usd_micros ? ` (charged ${usd(r.charged_usd_micros)})` : ""}.`;
        $("claimHandleInput").value = "";
        claim.hidden = true;
      } catch (e) { msg.textContent = errorText(e); }
      finally { claim.disabled = false; }
    };
  } catch (e) { msg.textContent = errorText(e); }
};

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

onTab("audit", () => {
  renderHandles();
  loadAudit(true);
});
