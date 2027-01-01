// The Endpoints tab: endpoints, subscriptions, push credentials, the webhook inspector and Slack.
import { $, all, errorText, listOf } from "./dom.js";
import { esc } from "./html.js";
import { renderInspection, verifyWebhookSignature } from "./inspector.js";
import { missingForwardTarget } from "./routing.js";
import { client, showBalance, state } from "./state.js";
import { onTab } from "./tabs.js";

/** @type {string | null} */
let slackTeamHint = null;
/** Back from Slack's OAuth page: say so, and pick that workspace in the bind form.
 *  @param {string | null} team @param {string | null} teamId */
export function slackInstalled(team, teamId) {
  $("epNotice").hidden = false;
  $("epNotice").textContent = `Slack is installed in ${team || "your workspace"}. Bind a channel below.`;
  slackTeamHint = teamId;
}
/** @type {Record<string, string>} */
const PLACEHOLDER = {
  email: "you@example.com",
  sms: "+15551234567",
  voice: "+15551234567",
  whatsapp: "+15551234567",
  webhook: "https://example.com/hook",
  discord: "https://discord.com/api/webhooks/<id>/<token>",
  telegram: "123456789 or @channel",
  matrix: "!roomid:matrix.org",
  mqtt: "home/alerts/doorbell",
  lxmf: "32 hex characters",
  meshtastic: "!a1b2c3d4 or channel:0",
  topic: "@you/all-alerts (forwards every matching message there)",
  fcm: "FCM registration token",
  apns: "APNs device token (hex)",
};
const syncEpKindFields = () => {
  const k = $("epKind").value;
  $("epAddr").placeholder = PLACEHOLDER[k] ?? "";
  $("epTelegramFields").hidden = k !== "telegram";
  $("epMatrixFields").hidden = k !== "matrix";
  $("epMqttFields").hidden = k !== "mqtt";
  // A topic endpoint forwards to another of your topics: offer them (chat topics can't be targets).
  if (k === "topic") {
    $("epAddr").setAttribute("list", "epTopicList");
    client().topics().then(({ topics }) => {
      $("epTopicList").innerHTML = topics.filter((/** @type {any} */ t) => !t.policy?.chat).map((/** @type {any} */ t) => `<option value="${esc(t.name)}">`).join("");
    }).catch(() => {});
  } else $("epAddr").removeAttribute("list");
};
$("epKind").onchange = syncEpKindFields;
/** @type {any[]} */
let endpoints = [];
async function loadEndpoints() {
  const c = client();
  const [eps, subs, teams, bindings, pcreds, owned] = await Promise.all([
    c.listEndpoints(),
    c.listSubscriptions(),
    c.listSlackTeams().catch(() => ({ teams: [] })),
    c.listSlackBindings().catch(() => ({ bindings: [] })),
    c.listPushCredentials().catch(() => ({ credentials: [] })),
    c.topics().catch(() => null),
  ]);
  endpoints = eps.endpoints;
  // Topic endpoints forward to another of your topics: no code to verify, but the target can go away.
  const topicNames = owned ? new Set(owned.topics.map((/** @type {any} */ t) => t.name)) : null;
  /** @param {any} e */
  const targetGone = (e) => !!topicNames && missingForwardTarget(e, topicNames);
  /** @param {any} e */
  const epKind = (e) => (e.kind === "topic" ? "topic (forward)" : e.kind);
  /** @param {any} e */
  const epStatus = (e) => e.kind === "topic"
    ? (targetGone(e) ? '<span class="bad" title="The target topic was deleted; subscriptions forwarding to it were paused.">target deleted</span>' : '<span class="ok">ready</span>')
    : e.verified ? '<span class="ok">verified</span>' : null;
  $("epRows").innerHTML = endpoints.map((e) => `<tr><td>${esc(epKind(e))}</td><td><code>${esc(e.address)}</code>${e.name ? ` <span class="muted">${esc(e.name)}</span>` : ""}${e.inbound_topic ? `<br><span class="muted">inbound → <code>${esc(e.inbound_topic)}</code></span>` : ""}</td><td>${epStatus(e) ?? `<span class="row"><input data-code="${esc(e.id)}" placeholder="6-digit code" inputmode="numeric" maxlength="6" aria-label="Verification code"><button class="secondary" data-verify="${esc(e.id)}">Verify</button></span>${e.consent ? `<p class="muted" data-consent>${esc(e.consent)}</p>` : ""}`}</td><td>${e.verified && !targetGone(e) ? `<button class="secondary" data-eptest="${esc(e.id)}" data-epkind="${esc(e.kind)}" data-epaddr="${esc(e.address)}"${e.kind === "topic" ? ' title="Publishes a real test message into that topic, which delivers it to its own subscribers (charged)."' : ""}>${e.kind === "topic" ? "Test (publishes)" : "Test"}</button> ` : ""}${e.verified && (e.kind === "sms" || e.kind === "whatsapp" || e.kind === "telegram") ? `<button class="secondary" data-epinbound="${esc(e.id)}">Inbound…</button> ` : ""}<button class="secondary" data-epdel="${esc(e.id)}">Delete</button></td></tr>`).join("") || `<tr><td colspan="4" class="muted">No endpoints yet. "Notify this browser" on Send / receive adds a Web Push one.</td></tr>`;
  /** @param {string} id */
  const label = (id) => { const e = endpoints.find((x) => x.id === id); return e ? `${e.kind} ${e.address}` : id; };
  $("subEp").innerHTML = endpoints.filter((e) => e.verified).map((e) => `<option value="${esc(e.id)}">${esc(label(e.id))}</option>`).join("") || `<option value="">No verified endpoints</option>`;
  /** @param {any} s */
  const pausedWhy = (s) => {
    const e = endpoints.find((x) => x.id === s.endpoint_id);
    return e && targetGone(e) ? ' <span class="bad" title="Its target topic was deleted. Recreate the topic and resume, or remove this.">paused: target deleted</span>' : ' <span class="bad">paused</span>';
  };
  $("subRows").innerHTML = subs.subscriptions.map((/** @type {any} */ s) => `<tr><td><code>${esc(s.topic)}</code>${s.paused ? pausedWhy(s) : ""}</td><td>${esc(label(s.endpoint_id))}</td><td>${s.after_s ? `${s.after_s}s` : "now"}</td><td>${s.min_priority ?? ""}</td><td><code>${esc([s.filter?.tags?.length ? `tags ${s.filter.tags.join(",")}` : "", s.filter?.tags_any?.length ? `any of ${s.filter.tags_any.join(",")}` : "", s.filter?.priority?.length ? `priority ${s.filter.priority.join(",")}` : ""].filter(Boolean).join("; "))}</code></td><td><button class="secondary" data-subedit="${esc(s.id)}">Edit…</button> <button class="secondary" data-subtoggle="${esc(s.id)}" data-subpaused="${s.paused ? "1" : ""}">${s.paused ? "Resume" : "Pause"}</button> <button class="secondary" data-subdel="${esc(s.id)}">Remove</button></td></tr>`).join("") || `<tr><td colspan="6" class="muted">No endpoint subscriptions.</td></tr>`;
  $("pushCredRows").innerHTML = (pcreds.credentials ?? []).map((/** @type {any} */ c) => {
    const info = c.kind === "apns" ? `${c.topic}${c.sandbox ? " (sandbox)" : ""} · ${c.team_id}/${c.key_id}` : `${c.project_id} · ${c.client_email}`;
    return `<tr><td>${esc(c.kind)}</td><td>${esc(c.name || "—")}</td><td><code>${esc(info)}</code></td><td>${c.is_default ? '<span class="ok">default</span>' : ""}</td><td><button class="secondary" data-pcdel="${esc(c.id)}">Delete</button></td></tr>`;
  }).join("") || `<tr><td colspan="5" class="muted">No BYO push credentials configured (using relay defaults if any).</td></tr>`;
  all("[data-pcdel]").forEach((b) => b.onclick = async () => {
    if (!confirm("Delete this push credential?")) return;
    await client().deletePushCredential(b.dataset.pcdel).catch((e) => alert(e.message));
    loadEndpoints();
  });
  $("slackTeam").innerHTML = teams.teams.map((/** @type {any} */ t) => `<option value="${esc(t.team_id)}">${esc(t.team_name || t.team_id)}</option>`).join("") || `<option value="">Install the app first</option>`;
  if (slackTeamHint && teams.teams.some((/** @type {any} */ t) => t.team_id === slackTeamHint)) $("slackTeam").value = slackTeamHint;
  $("slackBindingRows").innerHTML = (bindings.bindings ?? []).map((/** @type {any} */ b) => `<tr><td>${esc(b.team_name || b.team_id)}</td><td><code>${esc(b.channel)}</code></td><td><code>${esc(b.topic)}</code></td><td><button class="secondary" data-slackunbind-team="${esc(b.team_id)}" data-slackunbind-ch="${esc(b.channel)}">Unbind</button></td></tr>`).join("") || `<tr><td colspan="4" class="muted">No bound channels.</td></tr>`;
  all("[data-slackunbind-ch]").forEach((b) => b.onclick = async () => {
    if (!confirm("Unbind this Slack channel?")) return;
    await client().deleteSlackBinding(b.dataset.slackunbindTeam, b.dataset.slackunbindCh).catch((e) => alert(e.message));
    loadEndpoints();
  });
  const h = state.me?.handle ? `@${state.me.handle}/` : "";
  $("subTopicNew").value ||= $("pubTopic").value || `${h}alerts`;
  $("slackTopic").value ||= $("subTopicNew").value;
  all("[data-verify]").forEach((b) => b.onclick = async () => {
    const id = b.dataset.verify;
    const code = all(`[data-code="${CSS.escape(id)}"]`)[0].value.trim();
    try { await client().verifyEndpoint(id, code); loadEndpoints(); }
    catch (e) { alert(errorText(e)); }
  });
  all("[data-epinbound]").forEach((b) => b.onclick = async () => {
    const e = endpoints.find((x) => x.id === b.dataset.epinbound);
    const topic = prompt("Topic that texts from this number publish to (one you own). Leave empty to turn texting in off.", e?.inbound_topic ?? $("subTopicNew").value);
    if (topic === null) return;
    try { await client().updateEndpoint(b.dataset.epinbound, { inbound_topic: topic.trim() || null }); loadEndpoints(); }
    catch (err) { alert(errorText(err)); }
  });
  all("[data-epdel]").forEach((b) => b.onclick = async () => {
    if (!confirm("Delete this endpoint and its subscriptions?")) return;
    await client().deleteEndpoint(b.dataset.epdel).catch((e) => alert(e.message));
    loadEndpoints();
  });
  all("[data-eptest]").forEach((b) => b.onclick = async () => {
    if (b.dataset.epkind === "topic" && !confirm(`Publish a test message into ${b.dataset.epaddr}? It's a real message there: that topic delivers it to its own subscribers, and those deliveries are charged.`)) return;
    const out = $("insOut");
    b.disabled = true;
    out.innerHTML = '<p class="muted">Sending…</p>';
    try {
      const r = await client().testEndpoint(b.dataset.eptest, { title: $("insTitle").value, message: $("insMessage").value, priority: Number($("insPriority").value) });
      out.innerHTML = renderInspection(r);
      if (r.request) { $("sigHeader").value = r.request.headers["x-subetha-signature"] ?? ""; $("sigBody").value = r.request.body; }
      client().account().then((a) => { state.me = a; showBalance(a); }).catch(() => {});
    } catch (e) { out.innerHTML = `<p class="bad">${esc(errorText(e))}</p>`; }
    finally { b.disabled = false; $("inspector").scrollIntoView({ block: "nearest" }); }
  });
  all("[data-subedit]").forEach((b) => b.onclick = async () => {
    const s = subs.subscriptions.find((/** @type {any} */ x) => x.id === b.dataset.subedit);
    if (!s) return;
    const afterRaw = prompt("Escalate after seconds (0..3600):", String(s.after_s ?? 0));
    if (afterRaw === null) return;
    const prioRaw = prompt("Minimum priority (1..5, blank = none):", s.min_priority == null ? "" : String(s.min_priority));
    if (prioRaw === null) return;
    const tagsRaw = prompt("All of these tags (comma-separated, blank = no condition):", (s.filter?.tags ?? []).join(","));
    if (tagsRaw === null) return;
    const anyRaw = prompt("Any of these tags (comma-separated, blank = no condition):", (s.filter?.tags_any ?? []).join(","));
    if (anyRaw === null) return;
    const tags = listOf(tagsRaw);
    const tagsAny = listOf(anyRaw);
    const filter = { ...(s.filter?.priority?.length ? { priority: s.filter.priority } : {}), ...(tags.length ? { tags } : {}), ...(tagsAny.length ? { tags_any: tagsAny } : {}) };
    try {
      await client().updateSubscription(s.id, {
        after_s: Number(afterRaw) || 0,
        min_priority: prioRaw.trim() === "" ? null : Number(prioRaw),
        filter,
      });
      loadEndpoints();
    } catch (e) { alert(errorText(e)); }
  });
  all("[data-subtoggle]").forEach((b) => b.onclick = async () => {
    try { await client().updateSubscription(b.dataset.subtoggle, { paused: !b.dataset.subpaused }); loadEndpoints(); }
    catch (e) { alert(errorText(e)); }
  });
  all("[data-subdel]").forEach((b) => b.onclick = async () => {
    await client().deleteSubscription(b.dataset.subdel).catch((e) => alert(e.message));
    loadEndpoints();
  });
}
$("pcKind").onchange = () => {
  const apns = $("pcKind").value === "apns";
  $("pcApnsFields").hidden = !apns;
  $("pcFcmFields").hidden = apns;
};
$("pcAdd").onclick = async () => {
  /** @param {string} t */
  const say = (t) => { $("pcMsg").textContent = t; };
  try {
    const kind = $("pcKind").value;
    const body = kind === "apns"
      ? { kind, name: $("pcName").value.trim(), is_default: $("pcDefault").checked, key_id: $("pcKeyId").value.trim(), team_id: $("pcTeamId").value.trim(), topic: $("pcTopic").value.trim(), key_p8: $("pcKeyP8").value.trim(), sandbox: $("pcSandbox").checked }
      : { kind, name: $("pcName").value.trim(), is_default: $("pcDefault").checked, service_account: $("pcServiceAccount").value.trim() };
    await client().createPushCredential(body);
    $("pcKeyP8").value = "";
    $("pcServiceAccount").value = "";
    say("Saved.");
    loadEndpoints();
  } catch (e) { say(errorText(e)); }
};
$("sigCheck").onclick = async () => {
  const r = await verifyWebhookSignature($("sigSecret").value.trim(), $("sigHeader").value.trim(), $("sigBody").value, { toleranceS: null });
  $("sigOut").innerHTML = `<span class="${r.valid ? "ok" : "bad"}">${esc(r.reason)}</span>${r.age_s !== undefined ? ` <span class="muted">(signed ${esc(r.age_s)}s ago)</span>` : ""}`;
};
$("epAdd").onclick = async () => {
  const out = $("epOut"); out.hidden = false;
  try {
    const kind = $("epKind").value;
    /** @type {Record<string, unknown>} */
    const body = { kind, address: $("epAddr").value.trim(), name: $("epName").value.trim() || undefined };
    if (kind === "telegram" && $("epBotToken").value.trim()) body.bot_token = $("epBotToken").value.trim();
    if (kind === "matrix") {
      if ($("epHomeserver").value.trim()) body.homeserver = $("epHomeserver").value.trim();
      if ($("epAccessToken").value.trim()) body.access_token = $("epAccessToken").value.trim();
    }
    if (kind === "mqtt") {
      body.qos = Number($("epMqttQos").value);
      body.retain = $("epMqttRetain").checked;
    }
    const e = await client().request("POST", "/v1/endpoints", body);
    out.textContent = [e.secret ? `Signing secret (shown once): ${e.secret}` : "", e.note ?? "", e.verified ? "Verified." : "We sent a 6-digit code to the address: enter it in the table above."].filter(Boolean).join("\n");
    $("epAddr").value = "";
    $("epBotToken").value = "";
    $("epAccessToken").value = "";
    loadEndpoints();
  } catch (e) { out.textContent = errorText(e); }
};
$("subAdd").onclick = async () => {
  /** @param {string} t */
  const say = (t) => { $("subMsg").textContent = t; };
  /** @param {string} id */
  const csv = (id) => listOf($(id).value);
  const tags = csv("subTags"), tagsAny = csv("subTagsAny");
  const filter = { ...(tags.length ? { tags } : {}), ...(tagsAny.length ? { tags_any: tagsAny } : {}) };
  try {
    await client().request("POST", "/v1/subscriptions", {
      topic: $("subTopicNew").value.trim(),
      endpoint_id: $("subEp").value,
      after_s: Number($("subAfter").value) || 0,
      min_priority: $("subMinPrio").value ? Number($("subMinPrio").value) : undefined,
      filter: Object.keys(filter).length ? filter : undefined,
    });
    say("Added."); loadEndpoints();
  } catch (e) { say(errorText(e)); }
};
$("slackInstall").onclick = async () => {
  try { location.href = (await client().request("GET", "/v1/slack/install")).url; }
  catch (e) { $("slackMsg").textContent = errorText(e); }
};
$("slackBind").onclick = async () => {
  try {
    await client().request("POST", "/v1/slack/bindings", { team_id: $("slackTeam").value, channel: $("slackChannel").value.trim(), topic: $("slackTopic").value.trim() });
    $("slackMsg").textContent = "Bound."; loadEndpoints();
  } catch (e) { $("slackMsg").textContent = errorText(e); }
};

onTab("endpoints", loadEndpoints);
