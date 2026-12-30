// E2EE topic keys (spec §5.1).
import { $, all, errorMessage, errorText, when } from "./dom.js";
import { esc } from "./html.js";
import { subscribe } from "./inbox.js";
import { client, keyring, rememberKeys, saveKeyring, state, syncBrowserDeviceControls } from "./state.js";

const newKid = () => `k${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${SubEtha.protocol.base64urlEncode(crypto.getRandomValues(new Uint8Array(3)))}`;
/** @type {any[]} */
let keyDevices = [];
/** @param {any[]} topics */
export async function loadKeys(topics) {
  renderLocalKeys(); // first: these need nothing from the relay
  const sel = $("keyTopic");
  const current = sel.value;
  sel.innerHTML = topics.map((t) => `<option value="${esc(t.name)}">${esc(t.name)}</option>`).join("") || `<option value="">No topics yet</option>`;
  if (topics.some((t) => t.name === current)) sel.value = current;
  const { devices } = await client().request("GET", "/v1/devices");
  // Only signing keys (dev_…) can receive wrapped keys; devicebasedauth.org devices (dba:…) attach one first.
  keyDevices = devices.filter((/** @type {any} */ d) => !d.revoked_at && d.id.startsWith("dev_"));
  $("keyDevices").innerHTML = `<legend>Wrap new keys for these devices</legend>` + (keyDevices.map((d) => `<label class="check"><input type="checkbox" data-keydev="${esc(d.id)}" checked> ${esc(d.name || d.id.slice(0, 14) + "…")}</label>`).join("") || `<span class="muted">No devices with a signing key: the key can only be shared by hand.</span>`);
  await loadKeyRows();
}
async function loadKeyRows() {
  const topic = $("keyTopic").value;
  if (!topic) { $("keyRows").innerHTML = ""; return; }
  const { keys } = await client().listWrappedKeys(topic);
  /** @param {string} id */
  const name = (id) => keyDevices.find((d) => d.id === id)?.name || `${id.slice(0, 14)}…`;
  $("keyRows").innerHTML = keys.map((/** @type {any} */ k) => `<tr><td><code>${esc(k.kid)}</code></td><td>${esc(name(k.to))}</td><td>${esc(when(k.created_at))}</td><td><button class="secondary" data-keydel="${esc(k.kid)}" data-keydevice="${esc(k.to)}">Remove</button></td></tr>`).join("") || `<tr><td colspan="4" class="muted">No wrapped keys for this topic.</td></tr>`;
  all("[data-keydel]").forEach((b) => b.onclick = async () => {
    if (!confirm("Remove this wrapped key? That device won't be able to fetch it again (it keeps any copy it already has).")) return;
    await client().deleteWrappedKeys(topic, { kid: b.dataset.keydel, device: b.dataset.keydevice }).catch((e) => alert(e.message));
    loadKeyRows();
  });
}
/** @param {HTMLElement} el @param {string} text @param {string} [caption] */
function renderQrInto(el, text, caption) {
  const edge = window.SubEthaEdge;
  if (!edge?.encodeQr || !edge?.qrSvg) { el.hidden = true; return; }
  const svg = edge.qrSvg(edge.encodeQr(text, { ecl: "M" }), 3);
  el.hidden = false;
  el.innerHTML = `<div style="background:#fff;padding:6px;border-radius:6px;border:1px solid var(--border,#ddd)">${svg}</div>${caption ? `<small class="muted" style="display:block;margin-top:.35rem;word-break:break-all">${esc(caption)}</small>` : ""}`;
}
/** @param {string} topic @param {string} kid @param {string} key */
const keyShareUri = (topic, kid, key) => `subetha://key?topic=${encodeURIComponent(topic)}&kid=${encodeURIComponent(kid)}&key=${encodeURIComponent(key)}`;
/** @param {string} text */
function parseKeyShare(text) {
  const s = text.trim();
  if (s.startsWith("subetha://key?")) {
    const q = new URLSearchParams(s.slice("subetha://key?".length));
    const topic = q.get("topic"), kid = q.get("kid"), key = q.get("key");
    if (topic && kid && key) return { topic, kid, key };
  }
  if (s.startsWith("{")) {
    try {
      const o = JSON.parse(s);
      if (o?.topic && o?.kid && o?.key) return { topic: String(o.topic), kid: String(o.kid), key: String(o.key) };
    } catch { /* ignore */ }
  }
  return null;
}
function renderLocalKeys() {
  $("keyRemember").checked = rememberKeys();
  syncBrowserDeviceControls();
  $("localKeyRows").innerHTML = Object.entries(keyring).map(([t, k]) => `<tr><td><code>${esc(t)}</code></td><td><code>${esc(k.kid)}</code></td><td><button class="secondary" data-keyqr="${esc(t)}">QR</button> <button class="secondary" data-keyforget="${esc(t)}">Forget</button></td></tr>`).join("") || `<tr><td class="muted">No keys in this browser.</td></tr>`;
  all("[data-keyqr]").forEach((b) => b.onclick = () => {
    const t = b.dataset.keyqr, k = keyring[t];
    if (!k) return;
    const uri = keyShareUri(t, k.kid, k.key);
    $("keyOut").hidden = false;
    $("keyOut").textContent = `Topic: ${t}\nKey id: ${k.kid}\nKey: ${k.key}\nShare URI: ${uri}`;
    renderQrInto($("keyQr"), uri, `Scan to import E2EE key for ${t}`);
  });
  all("[data-keyforget]").forEach((b) => b.onclick = () => useKey(b.dataset.keyforget, null));
}
/** Adds (or with null, forgets) a topic key for this console, then re-subscribes so the inbox decrypts.
 *  @param {string} topic @param {{ kid: string; key: string } | null} k */
export function useKey(topic, k) {
  if (k) keyring[topic] = k; else delete keyring[topic];
  saveKeyring();
  client().setTopicKey(topic, k ? { kid: k.kid, key: SubEtha.protocol.base64urlDecode(k.key) } : null);
  renderLocalKeys();
  if (state.sub) subscribe();
}
$("keyTopic").onchange = () => loadKeyRows().catch((e) => { $("keyMsg").textContent = errorMessage(e); });
$("keyRemember").onchange = () => saveKeyring($("keyRemember").checked);
$("keyNew").onclick = async () => {
  const topic = $("keyTopic").value;
  /** @param {string} t */
  const say = (t) => { $("keyMsg").textContent = t; };
  if (!topic) return say("Pick a topic first.");
  const devices = all("[data-keydev]:checked").map((i) => i.dataset.keydev);
  const key = crypto.getRandomValues(new Uint8Array(32));
  const kid = newKid();
  try {
    if (devices.length) await client().shareTopicKey(topic, kid, key, devices);
    const k = { kid, key: SubEtha.protocol.base64urlEncode(key) };
    useKey(topic, k);
    const uri = keyShareUri(topic, kid, k.key);
    $("keyOut").hidden = false;
    $("keyOut").textContent = `Topic: ${topic}\nKey id: ${kid}\nKey: ${k.key}\nShare URI: ${uri}\n\nThis browser now encrypts to ${topic} with it. To share it out of band, scan the QR code or copy it now: SubEtha can't show it again.`;
    renderQrInto($("keyQr"), uri, `Scan to import E2EE key for ${topic}`);
    say(devices.length ? `Wrapped for ${devices.length} device${devices.length > 1 ? "s" : ""}.` : "Not wrapped for any device.");
    loadKeyRows();
  } catch (e) { say(errorText(e)); }
};
for (const id of ["keyAddTopic", "keyAddKey"]) {
  $(id).addEventListener("input", () => {
    const parsed = parseKeyShare($(id).value);
    if (!parsed) return;
    $("keyAddTopic").value = parsed.topic;
    $("keyAddKid").value = parsed.kid;
    $("keyAddKey").value = parsed.key;
  });
}
$("keyAdd").onclick = () => {
  const topic = $("keyAddTopic").value.trim(), kid = $("keyAddKid").value.trim(), key = $("keyAddKey").value.trim();
  try {
    if (!SubEtha.protocol.isTopic(topic)) throw new Error("not a topic name");
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(kid)) throw new Error("key ids are 1–64 characters of A–Z a–z 0–9 _ . -");
    if (SubEtha.protocol.base64urlDecode(key).length !== 32) throw new Error("a key is 32 bytes (43 base64url characters)");
    useKey(topic, { kid, key });
    $("keyAddKey").value = "";
    $("keyMsg").textContent = `Added a key for ${topic}.`;
  } catch (e) { $("keyMsg").textContent = errorMessage(e); }
};

$("genSecret").onclick = () => { $("topicName").value = SubEtha.protocol.secretTopic(); };
