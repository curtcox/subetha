// The topic policy form, kept in step with the policy's JSON.
import { $, all, listOf } from "./dom.js";

/** @param {any} p */
export function syncFormFromPolicy(p) {
  $("polPub").checked = !!p.public_publish;
  $("polRead").checked = !!p.public_read;
  $("polSig").checked = !!p.require_signature;
  $("polPaused").checked = !!p.paused;
  $("polRetentionH").value = p.retention_s != null ? String(Math.round((p.retention_s / 3600) * 100) / 100) : "";
  $("polDailyCap").value = p.daily_cap_micros != null ? String(p.daily_cap_micros / 1e6) : "";
  $("polMonthlyCap").value = p.monthly_cap_micros != null ? String(p.monthly_cap_micros / 1e6) : "";
  $("polMaxMsg").value = p.max_cost_per_message_micros != null ? String(p.max_cost_per_message_micros / 1e6) : "";
  $("polQuietStart").value = p.quiet_hours?.start ?? "";
  $("polQuietEnd").value = p.quiet_hours?.end ?? "";
  $("polQuietTz").value = p.quiet_hours?.tz ?? "";
  $("polAllow").value = (p.allow_transports ?? []).join(", ");
  $("polDeny").value = (p.deny_transports ?? []).join(", ");
  $("polRate").value = p.rate_per_min != null ? String(p.rate_per_min) : "";
  $("polBurst").value = p.burst != null ? String(p.burst) : "";
  $("polAnonRate").value = p.anon_rate_per_min != null ? String(p.anon_rate_per_min) : "";
  $("polAnonCap").value = p.anon_daily_cap_micros != null ? String(p.anon_daily_cap_micros / 1e6) : "";
  $("polMinPrio").value = p.min_priority ? Object.entries(p.min_priority).map(([k, v]) => `${k}:${v}`).join(", ") : "";
  $("polPublishers").value = (p.allowed_publishers ?? []).join(", ");
  $("polReaders").value = (p.allowed_readers ?? []).join(", ");
  $("polEmailSenders").value = (p.email_senders ?? []).join(", ");
  const dlSel = $("polDeadLetter");
  // A dead-letter topic that isn't in the list (deleted since, or not loaded yet) stays visible.
  if (p.dead_letter && ![...dlSel.options].some((o) => o.value === p.dead_letter)) dlSel.add(new Option(`${p.dead_letter} (not one of your topics now)`, p.dead_letter));
  dlSel.value = p.dead_letter ?? "";
  all("[data-dlon]").forEach((c) => { c.checked = (p.dead_letter_on ?? []).includes(c.dataset.dlon); });
  $("polDeadLetterCap").value = p.dead_letter_per_hour != null ? String(p.dead_letter_per_hour) : "";
}
function syncPolicyFromForm() {
  /** @type {any} */
  let base = {};
  try { base = JSON.parse($("topicPolicy").value || "{}"); } catch {}
  const p = { ...base };
  /** @param {string} k @param {boolean} v */
  const setBool = (k, v) => { if (v) p[k] = true; else delete p[k]; };
  /** @param {string} k @param {string} raw */
  const setList = (k, raw) => { const xs = listOf(raw); if (xs.length) p[k] = xs; else delete p[k]; };
  setBool("public_publish", $("polPub").checked);
  setBool("public_read", $("polRead").checked);
  setBool("require_signature", $("polSig").checked);
  setBool("paused", $("polPaused").checked);
  const ret = $("polRetentionH").value.trim();
  if (ret !== "") p.retention_s = Math.round(Number(ret) * 3600); else delete p.retention_s;
  const daily = $("polDailyCap").value.trim();
  if (daily !== "") p.daily_cap_micros = Math.round(Number(daily) * 1e6); else delete p.daily_cap_micros;
  const monthly = $("polMonthlyCap").value.trim();
  if (monthly !== "") p.monthly_cap_micros = Math.round(Number(monthly) * 1e6); else delete p.monthly_cap_micros;
  const maxm = $("polMaxMsg").value.trim();
  if (maxm !== "") p.max_cost_per_message_micros = Math.round(Number(maxm) * 1e6); else delete p.max_cost_per_message_micros;
  const qs = $("polQuietStart").value.trim(), qe = $("polQuietEnd").value.trim(), qtz = $("polQuietTz").value.trim();
  if (qs && qe) p.quiet_hours = qtz ? { start: qs, end: qe, tz: qtz } : { start: qs, end: qe }; else delete p.quiet_hours;
  setList("allow_transports", $("polAllow").value);
  setList("deny_transports", $("polDeny").value);
  const rate = $("polRate").value.trim();
  if (rate !== "") p.rate_per_min = Math.round(Number(rate)); else delete p.rate_per_min;
  const burst = $("polBurst").value.trim();
  if (burst !== "") p.burst = Math.round(Number(burst)); else delete p.burst;
  const anonRate = $("polAnonRate").value.trim();
  if (anonRate !== "") p.anon_rate_per_min = Math.round(Number(anonRate)); else delete p.anon_rate_per_min;
  const anonCap = $("polAnonCap").value.trim();
  if (anonCap !== "") p.anon_daily_cap_micros = Math.round(Number(anonCap) * 1e6); else delete p.anon_daily_cap_micros;
  const minPrioRaw = $("polMinPrio").value.trim();
  if (minPrioRaw) {
    /** @type {Record<string, number>} */
    const mp = {};
    for (const part of minPrioRaw.split(",")) {
      const [k, v] = part.split(":").map((/** @type {string} */ s) => s.trim());
      const n = Number(v);
      if (k && Number.isInteger(n) && n >= 1 && n <= 5) mp[k] = n;
    }
    if (Object.keys(mp).length) p.min_priority = mp; else delete p.min_priority;
  } else delete p.min_priority;
  setList("allowed_publishers", $("polPublishers").value);
  setList("allowed_readers", $("polReaders").value);
  setList("email_senders", $("polEmailSenders").value);
  const dl = $("polDeadLetter").value;
  if (dl) p.dead_letter = dl; else delete p.dead_letter;
  const dlOn = all("[data-dlon]").filter((c) => c.checked).map((c) => c.dataset.dlon);
  if (dlOn.length) p.dead_letter_on = dlOn; else delete p.dead_letter_on;
  const dlCap = $("polDeadLetterCap").value.trim();
  if (dlCap !== "") p.dead_letter_per_hour = Math.round(Number(dlCap)); else delete p.dead_letter_per_hour;
  $("topicPolicy").value = JSON.stringify(p, null, 2);
}
$("polForm").addEventListener("input", syncPolicyFromForm);
$("polForm").addEventListener("change", syncPolicyFromForm);
$("topicPolicy").addEventListener("input", () => { try { syncFormFromPolicy(JSON.parse($("topicPolicy").value || "{}")); } catch {} });

/** The dead-letter picker: the account's other non-chat topics. @param {any[]} topics @param {string} self */
export function fillDeadLetterOptions(topics, self) {
  const sel = $("polDeadLetter");
  sel.replaceChildren(new Option("None", ""), ...topics.filter((t) => t.name !== self && !t.policy?.chat).map((t) => new Option(t.name, t.name)));
}
