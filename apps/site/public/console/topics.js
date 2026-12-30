// The Topics tab: topics, and global topic names (NAMES_PLAN.md).
import { $, all, errorText, usd, when } from "./dom.js";
import { esc } from "./html.js";
import { deleteEffects, routingCell, topicLinks } from "./routing.js";
import { client, state } from "./state.js";
import { loadKeys } from "./topic-keys.js";
import { fillDeadLetterOptions, syncFormFromPolicy } from "./topic-policy.js";
import { onTab } from "./tabs.js";

async function loadTopics() {
  const c = client();
  const [{ topics }, eps, subs] = await Promise.all([
    c.topics(),
    c.listEndpoints().catch(() => ({ endpoints: [] })),
    c.listSubscriptions().catch(() => ({ subscriptions: [] })),
  ]);
  loadNames().catch((e) => { $("nameMsg").textContent = errorText(e); });
  loadKeys(topics).catch((e) => { $("keyMsg").textContent = errorText(e); });
  const links = topicLinks(topics, eps.endpoints, subs.subscriptions);
  // Refresh the dead-letter picker for whatever is in the editor, keeping its policy's choice.
  fillDeadLetterOptions(topics, $("topicName").value.trim());
  try { syncFormFromPolicy(JSON.parse($("topicPolicy").value || "{}")); } catch {}
  // The Endpoints count (active subscriptions) includes forwards (topic endpoints), so say how many.
  /** @param {any} t */
  const count = (t) => {
    const n = t.endpoint_subscriptions ?? 0, f = links.get(t.name)?.forwardsTo.filter((x) => !x.paused).length ?? 0;
    return f ? `${n} (${f} forward${f === 1 ? "" : "s"})` : String(n);
  };
  $("topicRows").innerHTML = topics.map((/** @type {any} */ t) => `<tr><td><code>${esc(t.name)}</code></td><td>${esc(count(t))}</td><td>${routingCell(t.name, links)}</td><td><code>${esc(JSON.stringify(t.policy))}</code></td><td><button class="secondary" data-edit="${esc(t.name)}">Edit</button> <button class="secondary" data-topicdel="${esc(t.name)}">Delete</button></td></tr>`).join("") || `<tr><td colspan=5 class="muted">No topics yet. Publishing to @${esc(state.me.handle)}/anything creates one.</td></tr>`;
  all("[data-topicdel]").forEach((b) => b.onclick = async () => {
    const name = b.dataset.topicdel;
    const effects = deleteEffects(name, links);
    if (!confirm(`Delete topic ${name}? This closes live connections and deletes its retained messages, subscriptions, and wrapped keys.${/^@/.test(name) && ![state.me.handle, ...(state.me.other_handles ?? [])].includes(name.slice(1).split("/")[0]) ? ` It was made by ${name.split("/")[0]}: that account can then make it again, and this one can't.` : ""}${effects.length ? `\n\nAlso:\n• ${effects.join("\n• ")}` : ""}`)) return;
    try { await client().deleteTopic(name); loadTopics(); } catch (e) { alert(errorText(e)); }
  });
  all("[data-edit]").forEach((b) => b.onclick = async () => {
    const t = topics.find((/** @type {any} */ x) => x.name === b.dataset.edit);
    $("topicName").value = t.name;
    $("topicPolicy").value = JSON.stringify(t.policy, null, 2);
    fillDeadLetterOptions(topics, t.name);
    syncFormFromPolicy(t.policy);
    $("topicSubs").hidden = true;
    try {
      const detail = await client().request("GET", `/v1/topics/${t.name}`);
      if (detail.subscribers) {
        $("topicSubs").hidden = false;
        $("topicSubs").textContent = `Subscribers right now: ${detail.subscribers.live} live connection${detail.subscribers.live === 1 ? "" : "s"}, ${detail.subscribers.queued} verified endpoint${detail.subscribers.queued === 1 ? "" : "s"}.`;
      }
    } catch {}
  });
}
// ---------- global topic names (NAMES_PLAN.md) ----------
async function loadNames() {
  const { names } = await client().names();
  $("nameRows").innerHTML = names.map((/** @type {any} */ n) => `<tr><td><code>${esc(n.name)}</code></td><td>${esc(when(n.bought_at))}</td><td>${esc(usd(n.paid_usd_micros ?? 0))}</td></tr>`).join("") || `<tr><td colspan="3" class="muted">You have no global names.</td></tr>`;
}
$("nameForm").onsubmit = async (/** @type {SubmitEvent} */ e) => {
  e.preventDefault();
  const name = $("globalName").value.trim().toLowerCase();
  const msg = $("nameMsg"), buy = $("nameBuy");
  buy.hidden = true;
  try {
    const n = await client().name(name);
    if (n.yours) { msg.textContent = `${name} is yours.`; return; }
    if (n.price_usd_micros === undefined) { msg.textContent = `${name} is ${n.status}.`; return; }
    msg.textContent = `${name} is ${n.status === "for_sale" ? "for sale" : "available"} for ${usd(n.price_usd_micros)}, once. Not refundable.`;
    buy.hidden = false;
    buy.textContent = `Buy ${name} for ${usd(n.price_usd_micros)}`;
    buy.onclick = async () => {
      if (!confirm(`Buy the topic name ${name} for ${usd(n.price_usd_micros)} from your balance? This can't be refunded.`)) return;
      buy.disabled = true;
      try { await client().buyName(name, n.price_usd_micros); msg.textContent = `${name} is yours. Publish to ${location.host}/${name}.`; buy.hidden = true; loadTopics(); }
      catch (err) { msg.textContent = errorText(err); }
      finally { buy.disabled = false; }
    };
  } catch (err) { msg.textContent = errorText(err); }
};
$("topicSave").onclick = async () => {
  try {
    await client().configureTopic($("topicName").value.trim(), JSON.parse($("topicPolicy").value || "{}"));
    $("topicMsg").textContent = "Saved."; loadTopics();
  } catch (e) { $("topicMsg").textContent = errorText(e); }
};

onTab("topics", loadTopics);
