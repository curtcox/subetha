// Structured message trace renderer (PLAN §3, §10, §11). Pure: takes a GET /v1/traces/:id JSON
// payload and returns HTML showing the summary, cost breakdown, delivery plan, dropped steps,
// delivery events timeline, and collapsible raw JSON. Buttons carry data-trace-topic/-id (open
// another trace) and data-redeliver (a subscription id); the console wires them up.

import { esc } from "./html.js";
/** @param {unknown} micros */
const usd = (micros) => `$${(Number(micros || 0) / 1e6).toFixed(6)}`;
/** @param {number | string | null | undefined} ms */
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : "—");
/** @param {string} attrs @param {string} label */
const btn = (attrs, label) => ` <button type="button" class="secondary" style="padding:1px 6px;font-size:12px" ${attrs}>${esc(label)}</button>`;
/** @param {string | null | undefined} topic @param {string | null | undefined} id */
const traceBtn = (topic, id) => (topic && id ? btn(`data-trace-topic="${esc(topic)}" data-trace-id="${esc(id)}"`, "Trace") : "");

/** Delivery outcomes that reached someone or were skipped on purpose, and ones that failed. Anything else is a note. @param {unknown} r */
const resultClass = (r) => {
  const s = String(r ?? "");
  if (s === "delivered" || s === "sent" || s.startsWith("skipped")) return "ok";
  if (s === "failed" || s === "not sent" || s === "queue failed" || s === "dead letter failed") return "bad";
  return "";
};
/** A failure worth replaying with POST /v1/redeliver (endpoint subscriptions only, not live connections). @param {any} e */
const redeliverable = (e) => typeof e.sub === "string" && e.sub.startsWith("sub_") && (e.result === "failed" || e.result === "not sent" || e.result === "dead-lettered");

/** @type {Record<string, string>} */
const STATE_CLASS = { acknowledged: "ok", pending: "muted", unacknowledged: "bad", undelivered: "bad" };
/** @type {Record<string, string>} */
const STATE_HINT = {
  acknowledged: "someone acknowledged it",
  pending: "escalation steps still to run",
  unacknowledged: "every step ran and reached someone, but nobody acknowledged it",
  undelivered: "every step ran and none reached anyone",
};

/** What a delivery event says beyond its result: where a forward or dead letter went, costs, the error.
 *  @param {any} e @param {string} id */
function eventDetail(e, id) {
  const parts = [];
  const d = e.detail && typeof e.detail === "object" ? e.detail : null;
  if (d && typeof d.topic === "string") {
    parts.push(`→ <code>${esc(d.topic)}</code>${d.depth ? ` (forward ${esc(d.depth)} of 4)` : ""}${d.duplicate ? " · already there" : ""}${traceBtn(d.topic, id)}`);
  } else if (d) {
    const json = JSON.stringify(d);
    parts.push(esc(json.length > 120 ? `${json.slice(0, 117)}…` : json));
  }
  if (e.result === "dead-lettered" && typeof e.topic === "string") parts.push(`→ <code>${esc(e.topic)}</code>${traceBtn(e.topic, e.message)}`);
  if (e.charged_micros !== undefined) parts.push(esc(`charged ${usd(e.charged_micros)}`));
  if (e.cost_micros !== undefined) parts.push(esc(`cost ${usd(e.cost_micros)}`));
  if (e.error) parts.push(esc(String(e.error)));
  return parts.join(" · ");
}

/** @param {Record<string, any>} t */
export function renderTrace(t) {
  const cost = t.cost_micros ?? {};
  const publish = Number(cost.publish ?? 0);
  const live = Number(cost.live ?? 0);
  const queued = Number(cost.queued ?? 0);
  const retMicros = Math.ceil(Number(cost.retention_nanos ?? 0) / 1000);
  const total = publish + live + queued + retMicros;

  const ackHtml = t.ack
    ? `<span class="ok">acked</span> via <code>${esc(t.ack.via ?? "unknown")}</code> at ${esc(fmtTime(t.ack.time))}`
    : `<span class="muted">not acked</span>`;

  const plan = Array.isArray(t.plan) ? t.plan : [];
  const dropped = Array.isArray(t.dropped) ? t.dropped : [];
  const events = Array.isArray(t.events) ? t.events : [];

  // With no plan there was nobody to deliver to: "undelivered" would read as a failure.
  const state = Array.isArray(t.plan) && t.plan.length ? t.delivery?.state : undefined;
  const stateHtml = state ? ` · <b>Delivery</b> <span class="${STATE_CLASS[state] ?? ""}" title="${esc(STATE_HINT[state] ?? "")}">${esc(state)}</span>` : "";
  const fwd = t.forwarded && typeof t.forwarded === "object" ? t.forwarded : null;
  const notes = [
    fwd ? `Forwarded from <code>${esc(fwd.from)}</code> (forward ${esc(fwd.depth)} of 4). The publish was paid for on that topic.${traceBtn(fwd.from, t.id)}` : "",
    t.dead_letter_event ? "This message is a dead letter: its own failed deliveries aren't dead-lettered again." : "",
  ].filter(Boolean).map((n) => `<p class="muted">${n}</p>`).join("");
  const summary = `
    <p><b>Message</b> <code>${esc(t.id)}</code> · <b>Published</b> ${esc(fmtTime(t.published))} · <b>Publisher</b> <code>${esc(t.publisher ?? "—")}</code> · <b>Ack</b> ${ackHtml}${stateHtml}</p>${notes}
    <div class="scroll"><table>
      <thead><tr><th>Publish</th><th>Live</th><th>Queued (reserved)</th><th>Retention</th><th>Total</th></tr></thead>
      <tbody><tr>
        <td>${esc(usd(publish))}</td>
        <td>${esc(usd(live))}</td>
        <td>${esc(usd(queued))}</td>
        <td>${esc(usd(retMicros))}</td>
        <td><b>${esc(usd(total))}</b></td>
      </tr></tbody>
    </table></div>`;

  const planHtml = plan.length
    ? `<h4>Delivery plan</h4><div class="scroll"><table>
        <thead><tr><th>Transport</th><th>Subscriber</th><th>When</th><th>SKU</th><th>Cost</th></tr></thead>
        <tbody>${plan.map((/** @type {any} */ d) => `<tr>
          <td><code>${esc(d.transport)}</code></td>
          <td class="muted"><code>${esc(d.subscriber)}</code></td>
          <td>${d.after_s ? `after ${esc(d.after_s)}s if unacked` : "immediately"}</td>
          <td><code>${esc(d.sku ?? "—")}</code></td>
          <td>${esc(usd(d.cost_micros))}</td>
        </tr>`).join("")}</tbody>
      </table></div>`
    : `<p class="muted">No subscribers matched at publish time (stored for later).</p>`;

  const droppedHtml = dropped.length
    ? `<h4>Dropped steps</h4><div class="scroll"><table>
        <thead><tr><th>Transport</th><th>Subscriber</th><th>Reason</th></tr></thead>
        <tbody>${dropped.map((/** @type {any} */ d) => `<tr>
          <td><code>${esc(d.transport)}</code></td>
          <td class="muted"><code>${esc(d.subscriber)}</code></td>
          <td>${esc(d.reason)}</td>
        </tr>`).join("")}</tbody>
      </table></div>`
    : "";

  // One Redeliver button per subscription, on its last failure (and only if nothing delivered after it).
  /** @type {Map<string, number>} */
  const lastFailure = new Map();
  events.forEach((/** @type {any} */ e, i) => {
    if (typeof e.sub !== "string") return;
    if (redeliverable(e)) lastFailure.set(e.sub, i);
    else if (e.result === "delivered") lastFailure.delete(e.sub);
  });
  const eventsHtml = events.length
    ? `<h4>Delivery events</h4><div class="scroll"><table>
        <thead><tr><th>Time</th><th>Transport</th><th>Subscriber</th><th>Result</th><th>Detail</th></tr></thead>
        <tbody>${events.map((/** @type {any} */ e, i) => `<tr>
            <td>${esc(fmtTime(e.at))}</td>
            <td><code>${esc(e.transport ?? "—")}</code></td>
            <td class="muted"><code>${esc(e.sub ?? e.subscriber ?? "—")}</code></td>
            <td class="${resultClass(e.result)}">${esc(e.result ?? "—")}</td>
            <td>${eventDetail(e, t.id)}${lastFailure.get(e.sub) === i ? btn(`data-redeliver="${esc(e.sub)}"`, "Redeliver") : ""}</td>
          </tr>`).join("")}</tbody>
      </table></div>`
    : "";

  const rawHtml = `<details><summary>Raw JSON</summary><pre>${esc(JSON.stringify(t, null, 2))}</pre></details>`;
  return `${summary}${planHtml}${droppedHtml}${eventsHtml}${rawHtml}`;
}
