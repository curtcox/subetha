// The Traces tab, recent messages and redelivery.
import { $, errorText } from "./dom.js";
import { esc } from "./html.js";
import { client } from "./state.js";
import { showTab } from "./tabs.js";
import { renderTrace } from "./trace.js";

/** @type {{ id: string; topic: string; label: string }[]} */
const recentMessages = [];
/** @param {any} m */
export function rememberRecentMessage(m) {
  if (!m?.id || !m?.topic) return;
  const idx = recentMessages.findIndex((x) => x.id === m.id);
  if (idx >= 0) recentMessages.splice(idx, 1);
  recentMessages.unshift({ id: m.id, topic: m.topic, label: `${m.topic} · ${m.title || (m.message || "").slice(0, 40) || m.id}` });
  if (recentMessages.length > 20) recentMessages.length = 20;
  const sel = $("traceRecent");
  if (!sel) return;
  sel.hidden = !recentMessages.length;
  sel.innerHTML = `<option value="">Pick a recent message…</option>` + recentMessages.map((x) => `<option value="${esc(x.topic)}|${esc(x.id)}">${esc(x.label)}</option>`).join("");
}

$("traceRecent").onchange = () => {
  const v = $("traceRecent").value;
  if (!v) return;
  const i = v.lastIndexOf("|");
  $("traceTopic").value = v.slice(0, i);
  $("traceId").value = v.slice(i + 1);
  $("traceBtn").click();
};
$("traceBtn").onclick = async () => {
  const out = $("traceOut"); out.hidden = false;
  try { out.innerHTML = renderTrace(await client().trace($("traceTopic").value.trim(), $("traceId").value.trim())); }
  catch (e) { out.innerHTML = `<p class="bad">${esc(errorText(e))}</p>`; }
};
/** Show another message's trace (a forward's target or source, a dead letter, a dead letter's original).
 *  @param {string} topic @param {string} id */
export function openTrace(topic, id) {
  $("traceTopic").value = topic;
  $("traceId").value = id;
  showTab("traces");
  $("traceBtn").click();
}
/** POST /v1/redeliver for one subscription, after a confirm (it's charged); the button shows the outcome.
 *  @param {HTMLButtonElement} button @param {string} topic @param {string} id @param {string} subscription */
export async function redeliverWith(button, topic, id, subscription) {
  if (!confirm(`Deliver message ${id} on ${topic} to ${subscription} again? It's charged as an API request plus the delivery.`)) return false;
  button.disabled = true;
  try {
    const r = await client().redeliver(topic, id, subscription);
    button.textContent = `Queued (${r.transport}, $${(r.cost_micros / 1e6).toFixed(6)})`;
    return true;
  } catch (e) {
    button.disabled = false;
    button.textContent = "Redeliver";
    alert(errorText(e));
    return false;
  }
}
$("traceOut").addEventListener("click", async (/** @type {MouseEvent} */ ev) => {
  const b = /** @type {HTMLButtonElement | null} */ (/** @type {Element | null} */ (ev.target)?.closest("button"));
  if (!b) return;
  if (b.dataset.traceId && b.dataset.traceTopic) openTrace(b.dataset.traceTopic, b.dataset.traceId);
  else if (b.dataset.redeliver) {
    const topic = $("traceTopic").value.trim(), id = $("traceId").value.trim();
    // Re-read the trace so the new "redelivery queued" event shows.
    if (await redeliverWith(b, topic, id, b.dataset.redeliver)) setTimeout(() => $("traceBtn").click(), 800);
  }
});
