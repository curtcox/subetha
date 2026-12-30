// The API explorer tab (explorer.js holds the logic that needs no page).
import { $, all, errorMessage } from "./dom.js";
import { esc } from "./html.js";
import { buildRequest, operations, toCurl } from "./explorer.js";
import { client, getToken, showBalance, state } from "./state.js";
import { onTab } from "./tabs.js";

/** @type {ReturnType<typeof operations> | null} */
let exOps = null;
async function loadExplorer() {
  if (exOps) return;
  try {
    const spec = await fetch("/openapi.json").then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
    exOps = operations(spec);
  } catch (e) { $("exDesc").textContent = `Couldn't load the OpenAPI document: ${errorMessage(e)}`; return; }
  drawOps();
}
function drawOps() {
  if (!exOps) return;
  const f = $("exFilter").value.trim().toLowerCase();
  const shown = exOps.filter((o) => !f || `${o.method} ${o.path} ${o.summary} ${o.tag} ${o.id}`.toLowerCase().includes(f));
  const prev = $("exOp").value;
  const tags = [...new Set(shown.map((o) => o.tag))];
  $("exOp").innerHTML = tags.map((t) => `<optgroup label="${esc(t)}">${shown.filter((o) => o.tag === t).map((o) => `<option value="${esc(o.id)}"${o.unsupported ? " disabled" : ""}>${o.method} ${esc(o.path)}${o.summary ? ` — ${esc(o.summary)}` : ""}</option>`).join("")}</optgroup>`).join("");
  const keep = shown.find((o) => o.id === prev && !o.unsupported) ?? shown.find((o) => !o.unsupported);
  if (keep) $("exOp").value = keep.id;
  drawOp();
}
function currentOp() { return exOps?.find((o) => o.id === $("exOp").value); }
function drawOp() {
  const op = currentOp();
  $("exOut").hidden = true; $("exStatus").textContent = "";
  if (!op) { $("exParams").innerHTML = ""; $("exDesc").textContent = "No matching operations."; $("exBodyWrap").hidden = true; return; }
  $("exDesc").textContent = (op.description || op.summary || "").replace(/`/g, "").split("\n\n")[0] + (op.stream ? " (Streams: the explorer reads for up to 10 seconds; add poll=1 to return at once.)" : "");
  const h = state.me?.handle ? `@${state.me.handle}/test` : "";
  /** @param {any} p */
  const guess = (p) => (/topic/i.test(p.name) ? h : p.example ?? p.schema?.example ?? p.schema?.default ?? "");
  $("exParams").innerHTML = op.params.map((p, i) => `<div><label for="exP${i}">${esc(p.name)} <span class="muted">${p.in}${p.required ? ", required" : ""}</span></label><input id="exP${i}" data-in="${p.in}" data-name="${esc(p.name)}" value="${esc(p.in === "path" ? guess(p) : "")}" placeholder="${esc(p.schema?.enum?.join(" | ") ?? p.schema?.type ?? "")}" title="${esc(p.description ?? "")}"></div>`).join("");
  $("exBodyWrap").hidden = !op.body;
  if (op.body) {
    const types = op.body.types ?? [{ type: op.body.type, example: op.body.example, binary: !!op.body.binary }];
    const sel = $("exBodyTypes");
    sel.hidden = types.length <= 1;
    sel.innerHTML = types.map((t) => `<option value="${esc(t.type)}">${esc(t.type)}</option>`).join("");
    const first = types[0];
    if (!first) return;
    sel.value = first.type;
    const applyMedia = () => {
      const m = types.find((t) => t.type === sel.value) ?? first;
      $("exBodyType").textContent = types.length <= 1 ? m.type : "";
      $("exFileWrap").hidden = !m.binary;
      $("exFile").value = "";
      $("exBody").hidden = !!m.binary;
      const text = typeof m.example === "string" ? m.example : m.example == null ? "" : JSON.stringify(m.example, null, 2);
      $("exBody").value = state.me?.handle ? text.replaceAll("@alice/", `@${state.me.handle}/`) : text;
    };
    sel.onchange = applyMedia;
    applyMedia();
  }
}
function exRequest() {
  const op = currentOp();
  if (!op) throw new Error("No operation selected.");
  const contentType = op.body ? ($("exBodyTypes").value || op.body.type) : undefined;
  const file = op.body && !$("exFileWrap").hidden ? $("exFile").files?.[0] ?? null : null;
  /** @type {{ path: Record<string, string>; query: Record<string, string>; header: Record<string, string>; contentType?: string; file?: File | null; body?: string }} */
  const values = { path: {}, query: {}, header: {}, contentType, file, body: op.body && !file ? $("exBody").value : undefined };
  all("#exParams input").forEach((el) => {
    const loc = /** @type {"path" | "query" | "header"} */ (el.dataset.in);
    values[loc][el.dataset.name] = el.value.trim();
  });
  return { op, req: buildRequest(location.origin, op, values) };
}
$("exFilter").oninput = () => exOps && drawOps();
$("exOp").onchange = drawOp;
$("exCurl").onclick = async () => {
  try {
    const { op, req } = exRequest();
    const text = toCurl(req, { auth: op.auth });
    $("exOut").hidden = false; $("exOut").textContent = text;
    await navigator.clipboard?.writeText(text).catch(() => {});
  } catch (e) { $("exStatus").textContent = errorMessage(e); }
};
$("exSend").onclick = async () => {
  let built;
  try { built = exRequest(); } catch (e) { $("exStatus").textContent = errorMessage(e); return; }
  const { op, req } = built;
  /** @type {Record<string, string>} */
  const headers = { ...req.headers };
  const token = op.auth ? await getToken() : null;
  if (token) headers.Authorization = `Bearer ${token}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), op.stream ? 10_000 : 30_000);
  const t0 = performance.now();
  $("exStatus").textContent = "Sending…"; $("exOut").hidden = false; $("exOut").textContent = "";
  try {
    const r = await fetch(req.url, { method: req.method, headers, body: req.body, signal: ctrl.signal, redirect: "manual" });
    const head = `HTTP ${r.status} ${r.statusText}\n${[...r.headers].filter(([k]) => /^(content-type|retry-after|location|x-|idempotency)/i.test(k)).map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n`;
    $("exOut").textContent = head;
    if (op.stream && r.body) {
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      try { for (;;) { const { value, done } = await reader.read(); if (done) break; $("exOut").textContent += value; } } catch (e) { if (/** @type {{ name?: string } | null | undefined} */ (e)?.name !== "AbortError") throw e; }
    } else {
      const text = await r.text();
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      $("exOut").textContent += pretty;
    }
    $("exStatus").textContent = `${r.status} in ${Math.round(performance.now() - t0)} ms`;
    if (r.ok && state.me) client().account().then((a) => { state.me = a; showBalance(a); }).catch(() => {});
  } catch (e) {
    $("exStatus").textContent = /** @type {{ name?: string } | null | undefined} */ (e)?.name === "AbortError" ? `Stopped after ${Math.round((performance.now() - t0) / 1000)} s` : `Failed: ${errorMessage(e)}`;
  } finally { clearTimeout(timer); }
};

onTab("explorer", loadExplorer);
