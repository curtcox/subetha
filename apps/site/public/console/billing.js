// The Billing tab: spending limits, SMS and voice countries, usage, ledger, prices and payments.
import { $, all, errorText, fromUsdInput, listOrNull, toUsdInput, usd } from "./dom.js";
import { esc } from "./html.js";
import { showBalance, state } from "./state.js";
import { renderUsageChart } from "./usage-chart.js";
import { onTab } from "./tabs.js";

$("capSave").onclick = async () => {
  try {
    await state.client.updateAccount({
      daily_cap_micros: fromUsdInput($("capDaily").value),
      monthly_cap_micros: fromUsdInput($("capMonthly").value),
      allow_transports: listOrNull($("capAllow").value),
      deny_transports: listOrNull($("capDeny").value),
      oauth_daily_cap_micros: fromUsdInput($("capOauth").value),
      paused: $("capPaused").checked,
    });
    state.me = await state.client.account();
    $("capMsg").textContent = "Saved.";
  } catch (e) { $("capMsg").textContent = errorText(e); }
};

const perUnit = (p, tier) => (p ? `$${((p[tier] ?? p.standard) / 1e6).toFixed(4)}` : "—");
async function loadTelephonyCountries() {
  const box = $("telCountries");
  try {
    const { countries, updated_at } = await state.client.destinationPrices();
    const on = new Set(state.me.telephony_countries ?? []);
    box.innerHTML = `<table><thead><tr><th></th><th>Country</th><th>SMS / segment</th><th>Voice / min</th></tr></thead><tbody>${Object.entries(countries).map(([iso, c]) =>
      `<tr><td><input type="checkbox" data-country="${esc(iso)}" style="width:auto" ${on.has(iso) ? "checked" : ""} aria-label="${esc(c.name)}"></td><td>${esc(c.name)} <small class="muted">${esc(c.calling_code)}</small></td><td>${perUnit(c.sms_usd_micros, state.me.tier)}</td><td>${perUnit(c.voice_usd_micros_per_minute, state.me.tier)}</td></tr>`).join("")}</tbody></table>` +
      `<small class="muted">${updated_at ? `Prices updated ${new Date(updated_at * 1000).toLocaleString()} (${esc(state.me.tier)} tier).` : "No prices yet today."}</small>`;
  } catch (e) { box.textContent = errorText(e); }
}
$("telSave").onclick = async () => {
  try {
    const list = all("[data-country]").filter((x) => x.checked).map((x) => x.dataset.country);
    await state.client.updateAccount({ telephony_countries: list });
    state.me = await state.client.account();
    $("telMsg").textContent = "Saved.";
  } catch (e) { $("telMsg").textContent = errorText(e); }
};

/** Money lives in tally: point at it, and say who pays (the linked devicebasedauth.org identity). */
function renderTally() {
  if (state.me.topup_url) $("tallyLink").href = $("transferLink").href = state.me.topup_url;
  $("transferCard").hidden = !state.me.dba_account;
  $("transferId").textContent = state.me.dba_account ?? "";
  $("tallyNotice").textContent = state.me.dba_linked
    ? "Your linked devicebasedauth.org identity pays for this account."
    : "Link a devicebasedauth.org identity (Devices tab) to pay: tally keeps money for devicebasedauth.org accounts.";
}

$("transferReady").onclick = async () => {
  $("transferReady").disabled = true;
  try {
    const r = await state.client.request("POST", "/v1/account/release-money");
    $("transferMsg").textContent = r.settled
      ? `Ready.${r.reserved_usd_micros ? ` ${usd(r.reserved_usd_micros)} is still set aside for rent and messages on their way; what isn't used comes back to the allowance.` : ""} If tally says a withdrawal is waiting, press this again.`
      : "tally couldn't settle what this account used yet. Try again in a minute.";
  } catch (e) { $("transferMsg").textContent = errorText(e); } finally { $("transferReady").disabled = false; }
};

let limitsDirty = false;
for (const id of ["capDaily", "capMonthly", "capAllow", "capDeny", "capOauth", "capPaused"]) {
  $(id).addEventListener("input", () => { limitsDirty = true; });
  $(id).addEventListener("change", () => { limitsDirty = true; });
}
function renderLimits(a) {
  $("capDaily").value = toUsdInput(a.daily_cap_micros);
  $("capMonthly").value = toUsdInput(a.monthly_cap_micros);
  $("capAllow").value = (a.allow_transports ?? []).join(", ");
  $("capDeny").value = (a.deny_transports ?? []).join(", ");
  $("capOauth").value = toUsdInput(a.oauth_daily_cap_micros);
  $("capPaused").checked = !!a.paused;
}

let ledgerNextAfter = 0;
function loadUsage() {
  const days = Number($("usageDays")?.value || 30);
  state.client.usage(days).then((u) => renderUsageChart($("usageChart"), u)).catch((e) => { $("usageChart").textContent = errorText(e); });
}
$("usageDays").onchange = loadUsage;
async function loadLedgerPage(reset) {
  if (reset) { ledgerNextAfter = 0; $("ledgerRows").innerHTML = ""; }
  const { entries } = await state.client.ledger(ledgerNextAfter, 100);
  const rowsHtml = entries.slice().reverse().map((e) => `<tr><td>${e.seq}</td><td>${e.kind}</td><td>${usd(e.amount)}</td><td>${usd(e.available_after)}</td><td><code>${esc(e.ref)}</code></td><td>${new Date(e.time).toLocaleString()}</td></tr>`).join("");
  if (reset) $("ledgerRows").innerHTML = rowsHtml;
  else $("ledgerRows").insertAdjacentHTML("afterbegin", rowsHtml);
  ledgerNextAfter = entries.length ? entries[entries.length - 1].seq : ledgerNextAfter;
  $("ledgerMore").hidden = entries.length < 100;
}
$("ledgerMore").onclick = () => loadLedgerPage(false);

async function loadBilling() {
  limitsDirty = false;
  if (state.me) renderLimits(state.me);
  state.me = await state.client.account();
  showBalance(state.me);
  renderTally();
  loadTelephonyCountries();
  loadUsage();
  if (!limitsDirty) renderLimits(state.me);
  loadPayments();
  const [, prices] = await Promise.all([loadLedgerPage(true), state.client.prices()]);
  const tier = state.me.tier || "standard";
  $("priceTable").innerHTML = `<p class="muted" style="margin-top:0">Current volume tier: <strong>${esc(tier)}</strong></p><table>${Object.entries(prices.skus).map(([id, s]) => `<tr><td>${esc(s.description)}</td><td>$${((s.price_nanos[tier] ?? s.price_nanos.standard) / 1e9).toPrecision(3)} / ${esc(s.unit)}</td></tr>`).join("")}</table>`;
}
async function loadPayments() {
  try {
    const { payments } = await state.client.payments();
    $("paymentsEmpty").hidden = payments.length > 0;
    $("paymentRows").innerHTML = payments.map((p) => {
      const status = p.disputed ? '<span class="bad">disputed</span>' : p.refunded_micros ? `refunded ${usd(p.refunded_micros)}` : p.kind === "auto_recharge" ? "auto-recharge" : "paid";
      return `<tr><td>${new Date(p.created_at).toLocaleDateString()}</td><td>${usd(p.amount_micros)}</td><td>${usd(p.fee_micros)}</td><td>${usd(p.credit_micros)}</td><td>${status}</td><td><button class="secondary" data-receipt="${esc(p.id)}">Receipt</button></td></tr>`;
    }).join("");
    all("[data-receipt]").forEach((b) => b.onclick = async () => {
      // The receipt needs the bearer token, so fetch it and open it from a blob URL.
      const win = window.open("", "_blank");
      try {
        const url = URL.createObjectURL(new Blob([await state.client.receipt(b.dataset.receipt)], { type: "text/html" }));
        if (win) win.location.href = url; else location.href = url;
      } catch (e) { if (win) win.close(); alert(`receipt: ${errorText(e)}`); }
    });
  } catch (e) { $("paymentRows").innerHTML = `<tr><td colspan="6">${esc(errorText(e))}</td></tr>`; }
}

onTab("billing", loadBilling);
