// The live inbox, and Web Push for this browser.
import { $, all, errorText, listOf } from "./dom.js";
import { esc } from "./html.js";
import { problem, step } from "./report.js";
import { client, state } from "./state.js";
import { openTrace, redeliverWith, rememberRecentMessage } from "./traces.js";

/** @param {unknown} u */
const safeHref = (u) => {
  if (typeof u !== "string") return null;
  if (u.startsWith("/file/")) return u;
  try {
    const p = new URL(u);
    return p.protocol === "https:" || p.protocol === "http:" ? p.toString() : null;
  } catch { return null; }
};

/** @param {string | null | undefined} raw */
function renderMarkdown(raw) {
  let s = esc(raw ?? "");
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  return s.replace(/\n/g, "<br>");
}

/** A dead-letter event's JSON body (ROUTING_PLAN.md §3), or null for any other message. @param {any} m */
function deadLetterBody(m) {
  if (m.enc || !m.tags?.includes("dead-letter") || m.content_type !== "application/json") return null;
  try {
    const b = JSON.parse(m.message);
    return b && typeof b.topic === "string" && (typeof b.id === "string" || b.reason === "suppressed") ? b : null;
  } catch { return null; }
}
/** @type {Record<string, string>} */
const DEAD_REASON = { failed: "failed for good", not_sent: "couldn't be sent", unacknowledged: "escalation ran out with no acknowledgement", suppressed: "held back by the hourly cap" };
/** @param {any} m @param {any} b */
function deadLetterHtml(m, b) {
  /** @param {string} attrs @param {string} label */
  const small = (attrs, label) => `<button type="button" class="secondary" style="padding:1px 6px;font-size:12px" ${attrs}>${esc(label)}</button>`;
  const facts = [
    b.transport ? `<code>${esc(b.transport)}</code>` : "",
    b.subscription ? `subscription <code>${esc(b.subscription)}</code>` : "",
    b.attempts !== undefined ? `${esc(b.attempts)} attempt${b.attempts === 1 ? "" : "s"}` : "",
    b.steps !== undefined ? `${esc(b.delivered ?? 0)} of ${esc(b.steps)} steps reached someone` : "",
    b.suppressed && b.id ? `<span class="bad">${esc(b.suppressed)} more suppressed by the hourly cap</span>` : "",
  ].filter(Boolean).join(" · ");
  const buttons = [
    b.id ? small(`data-original-topic="${esc(b.topic)}" data-original-id="${esc(b.id)}"`, "Trace original") : "",
    b.id && b.subscription ? small(`data-redeliver-topic="${esc(b.topic)}" data-redeliver-id="${esc(b.id)}" data-redeliver-sub="${esc(b.subscription)}"`, "Redeliver") : "",
  ].join(" ");
  return `<b>${esc(m.title ?? "Dead letter")}</b> <span class="bad">${esc(DEAD_REASON[b.reason] ?? b.reason ?? "")}</span><br>`
    + `<code>${esc(b.topic)}</code>${b.id ? ` message <code>${esc(b.id)}</code>` : ""}${facts ? ` · ${facts}` : ""}`
    + `${b.error ? `<br><span class="muted">${esc(b.error)}</span>` : ""}<br>${buttons}`;
}

/** @param {any} m */
function renderInboxItem(m) {
  rememberRecentMessage(m);
  const li = document.createElement("li");
  const tags = m.tags?.length ? ` · ${m.tags.map((/** @type {string} */ t) => `<code>${esc(t)}</code>`).join(" ")}` : "";
  const sender = m.sender ? ` · <code title="${esc(m.sender)}">${esc(m.sender.slice(0, 12))}…</code>` : "";
  const traceBtn = m.id ? ` <button type="button" class="secondary" style="padding:1px 6px;font-size:12px" data-trace-topic="${esc(m.topic)}" data-trace-id="${esc(m.id)}">Trace</button>` : "";
  const msgHtml = m.content_type === "text/markdown" ? renderMarkdown(m.message) : esc(m.message);
  const dead = deadLetterBody(m);
  const body = dead ? deadLetterHtml(m, dead) : m.enc ? `<span class="muted">🔒 Encrypted with key <code>${esc(m.enc.kid)}</code>, which isn't in this browser (Topics → End-to-end encryption keys).</span>` : `${m.title ? `<b>${esc(m.title)}</b> ` : ""}${msgHtml}`;
  const extras = [];
  const clickUrl = !m.enc && safeHref(m.click);
  if (clickUrl) extras.push(`<a href="${esc(clickUrl)}" target="_blank" rel="noopener noreferrer">${esc(clickUrl)}</a>`);
  const attUrl = !m.enc && m.attachment && safeHref(m.attachment.url);
  if (attUrl) {
    const size = typeof m.attachment.size === "number" ? ` (${m.attachment.size.toLocaleString()} B)` : "";
    const img = /^image\//.test(m.attachment.type ?? "") ? `<br><img src="${esc(attUrl)}" alt="${esc(m.attachment.name)}" style="max-width:220px;max-height:140px;border-radius:4px;margin-top:4px">` : "";
    extras.push(`📎 <a href="${esc(attUrl)}" target="_blank" rel="noopener noreferrer">${esc(m.attachment.name || "attachment")}</a>${esc(size)}${img}`);
  }
  if (!m.enc && Array.isArray(m.actions) && m.actions.length) {
    const links = m.actions.map((/** @type {any} */ a) => {
      const u = a.action === "view" ? safeHref(a.url) : null;
      return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">[${esc(a.label)}]</a>` : `<span class="muted">[${esc(a.label)}]</span>`;
    });
    extras.push(links.join(" "));
  }
  li.innerHTML = `<span class="muted">${new Date(m.time * 1000).toLocaleTimeString()} ${esc(m.topic)} p${m.priority ?? 3}${tags}${sender}</span>${traceBtn}<br>${body}${extras.length ? `<br><small>${extras.join(" · ")}</small>` : ""}`;
  all("[data-redeliver-sub]", li).forEach((b) => b.addEventListener("click", () => void redeliverWith(b, b.dataset.redeliverTopic, b.dataset.redeliverId, b.dataset.redeliverSub)));
  all("[data-original-id]", li).forEach((b) => b.addEventListener("click", () => openTrace(b.dataset.originalTopic, b.dataset.originalId)));
  all("[data-trace-id]", li).forEach((b) => b.addEventListener("click", () => openTrace(b.dataset.traceTopic, b.dataset.traceId)));
  return li;
}

const MAX_INBOX_ITEMS = 200;
export function subscribe() {
  state.sub?.close();
  $("inbox").replaceChildren();
  const topics = listOf($("subTopic").value);
  const priority = /** @type {string} */ ($("inboxPrio").value).split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 5);
  const tags = listOf($("inboxTags").value);
  const sinceVal = $("inboxSince")?.value;
  $("subStop").hidden = false;
  state.sub = client().subscribe(topics, (m) => {
    const list = $("inbox");
    list.prepend(renderInboxItem(m));
    while (list.children.length > MAX_INBOX_ITEMS) list.lastElementChild?.remove();
  }, { ...(sinceVal ? { since: sinceVal } : {}), ...(priority.length ? { priority } : {}), ...(tags.length ? { tags } : {}), onError: (e) => console.warn(e) });
}
$("subBtn").onclick = subscribe;
$("subStop").onclick = () => { state.sub?.close(); state.sub = null; $("subStop").hidden = true; };
$("inboxClear").onclick = () => { $("inbox").replaceChildren(); };

// Say so before the button is pressed: one that can't work looks broken.
const noPush = SubEtha.browserPushProblem();
$("pushBtn").hidden = !!noPush;
if (noPush) $("pushMsg").textContent = noPush;
$("pushBtn").onclick = async () => {
  const topics = listOf($("subTopic").value).map((topic) => ({ topic }));
  /** @param {string} t */
  const say = (t, on = false) => { $("pushMsg").textContent = t; step("notifications", { said: on ? "on" : t, permission: globalThis.Notification?.permission }); };
  if (!topics.length) return say("Enter the topics to be notified about first, above.");
  $("pushBtn").disabled = true;
  try {
    const r = await SubEtha.turnOnBrowserPush({ client: client(), topics, onStep: say });
    say(r.message, r.on);
  }
  catch (e) { say(errorText(e)); problem("notifications failed", e); }
  finally { $("pushBtn").disabled = false; }
};
