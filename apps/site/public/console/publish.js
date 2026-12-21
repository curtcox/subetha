// The Compose panel: publish, dry run and copy as code.
import { $, load, store, usd } from "./dom.js";
import { LANGUAGES, LANGUAGE_NAMES, snippet } from "./snippets.js";
import { showBalance, state } from "./state.js";
import { rememberRecentMessage } from "./traces.js";

function parseActionsInput(raw) {
  const t = raw.trim();
  if (!t) return undefined;
  if (t.startsWith("[")) return JSON.parse(t);
  return t.split(";").map((part) => {
    const [action, label, url, ...rest] = part.split(",").map((f) => f.trim());
    if (!action || !label) throw { code: "bad_request", message: "actions look like: view, Open, https://example.com" };
    const a = { action, label };
    if (url) a.url = url;
    for (const kv of rest) {
      const [k, v] = kv.split("=", 2);
      if (k && v !== undefined) a[k] = v === "true" ? true : v === "false" ? false : v;
    }
    return a;
  });
}
function pubOpts() {
  const tags = $("pubTags").value.split(",").map((s) => s.trim()).filter(Boolean);
  const deny = $("pubDeny").value.split(",").map((s) => s.trim()).filter(Boolean);
  const allow = $("pubAllow").value.split(",").map((s) => s.trim()).filter(Boolean);
  const maxRaw = $("pubMaxCost").value.trim();
  const deadlineRaw = $("pubDeadline").value.trim();
  /** @type {any} */
  const route = { mode: $("pubMode").value };
  if (maxRaw !== "") route.maxCostUsd = Number(maxRaw);
  if (deadlineRaw !== "") route.deadlineS = Math.floor(Number(deadlineRaw));
  if (deny.length) route.deny = deny;
  if (allow.length) route.allow = allow;
  /** @type {any} */
  const o = {
    title: $("pubTitle").value || undefined,
    priority: Number($("pubPrio").value),
    tags,
    click: $("pubClick").value.trim() || undefined,
    icon: $("pubIcon").value.trim() || undefined,
    actions: parseActionsInput($("pubActions").value),
    contentType: $("pubMarkdown").checked ? "text/markdown" : undefined,
    idempotencyKey: $("pubIdem").value.trim() || undefined,
    route,
    sign: !!(state.browserDeviceKey && $("pubSign").checked),
  };
  return o;
}
$("pubFile").onchange = () => { $("pubFileClear").hidden = !$("pubFile").files?.length; };
$("pubFileClear").onclick = () => { $("pubFile").value = ""; $("pubFileClear").hidden = true; };

$("pubBtn").onclick = async () => {
  const out = $("pubOut"); out.hidden = false;
  try {
    const topic = $("pubTopic").value.trim();
    const o = pubOpts();
    const file = $("pubFile").files?.[0];
    const m = file
      ? await state.client.publishFile(topic, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), type: file.type || "application/octet-stream" }, { ...o, message: $("pubMsg").value || undefined })
      : await state.client.publish(topic, $("pubMsg").value || "triggered", o);
    if (file) { $("pubFile").value = ""; $("pubFileClear").hidden = true; }
    out.textContent = JSON.stringify(m, null, 2);
    rememberRecentMessage(m);
    $("traceTopic").value = m.topic; $("traceId").value = m.id;
    state.me = await state.client.account(); showBalance(state.me);
  } catch (e) { out.textContent = `${e.code ?? "error"}: ${e.message}`; }
};

$("dryBtn").onclick = async () => {
  const out = $("pubOut"); out.hidden = false;
  try {
    const topic = $("pubTopic").value.trim();
    const o = pubOpts();
    const file = $("pubFile").files?.[0];
    const e = file
      ? await state.client.estimateFile(topic, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), type: file.type || "application/octet-stream" }, { ...o, message: $("pubMsg").value || undefined })
      : await state.client.estimate(topic, $("pubMsg").value || "test", o);
    out.textContent = `Estimated cost: ${usd(e.estimate_usd_micros)}\n\n` + (e.plan.length ? e.plan.map((d) => `${d.transport.padEnd(8)} ${usd(d.cost_micros)}${d.after_s ? `  (after ${d.after_s}s if unacked)` : ""}`).join("\n") : "No subscribers right now: the message would be stored for later.");
  } catch (e) { out.textContent = `${e.code ?? "error"}: ${e.message}`; }
};

$("copyLang").innerHTML = LANGUAGES.map((l) => `<option value="${l}">${LANGUAGE_NAMES[l]}</option>`).join("");
$("copyLang").value = load("subetha.copyLang") || "curl";
$("copyLang").onchange = () => store("subetha.copyLang", $("copyLang").value);
$("curlBtn").onclick = async () => {
  try {
    const o = pubOpts();
    const file = $("pubFile").files?.[0];
    const text = snippet($("copyLang").value, {
      baseUrl: location.origin, topic: $("pubTopic").value.trim(), message: $("pubMsg").value || "triggered",
      title: o.title, priority: o.priority, tags: o.tags, click: o.click, icon: o.icon,
      actions: o.actions, file: file ? { name: file.name, type: file.type || "application/octet-stream" } : undefined,
      sign: o.sign, markdown: o.contentType === "text/markdown", idempotencyKey: o.idempotencyKey,
      mode: o.route.mode, maxCostUsd: o.route.maxCostUsd, deadlineS: o.route.deadlineS, deny: o.route.deny, allow: o.route.allow,
    });
    $("pubOut").hidden = false; $("pubOut").textContent = text;
    await navigator.clipboard?.writeText(text).catch(() => {});
  } catch (e) { $("pubOut").hidden = false; $("pubOut").textContent = `${e.code ?? "error"}: ${e.message}`; }
};
