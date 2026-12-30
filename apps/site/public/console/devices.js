// The Devices tab: this browser as a device, the devicebasedauth.org link, and the account's devices.
import { loadClerkLink } from "./clerk.js";
import { $, all, errorText, listOf, load, store, transportsOrNull, when } from "./dom.js";
import { esc } from "./html.js";
import { BROWSER_SEED, browserCapabilities, client, makeClient, state, showWho, syncBrowserDeviceControls } from "./state.js";
import { useKey } from "./topic-keys.js";
import { onTab } from "./tabs.js";

/** @param {any[]} devices */
function renderThisBrowser(devices) {
  syncBrowserDeviceControls();
  const mine = state.browserDeviceKey ? devices.find((d) => d.id === state.browserDeviceKey.deviceId && !d.revoked_at) : null;
  if (mine) {
    $("thisDevStatus").innerHTML = `<span class="ok">Enrolled</span> as <b>${esc(mine.name || "This browser")}</b> (<code>${esc(mine.id)}</code>) · capabilities: <code>${esc((mine.capabilities ?? []).join(", "))}</code>`;
    $("thisDevSetup").hidden = true;
    $("thisDevActions").hidden = false;
  } else {
    $("thisDevStatus").textContent = state.browserDeviceKey
      ? "This browser has a local key, but it isn't active on this account (it may have been revoked)."
      : `Not enrolled yet. Detected capabilities: ${browserCapabilities().join(", ")}.`;
    $("thisDevSetup").hidden = false;
    $("thisDevActions").hidden = true;
  }
}
/** @param {(t: string) => void} say */
async function loadWrappedKeysForBrowser(say) {
  if (!state.browserDeviceKey) return say("Enroll this browser as a device first.");
  try {
    const devClient = new SubEtha({ baseUrl: location.origin, deviceKey: state.browserDeviceKey, signRequests: true });
    const loaded = await devClient.loadTopicKeys();
    const topics = Object.keys(loaded);
    for (const [t, k] of /** @type {[string, any][]} */ (Object.entries(loaded))) {
      useKey(t, { kid: k.kid, key: SubEtha.protocol.base64urlEncode(k.key) });
    }
    say(topics.length ? `Loaded ${topics.length} topic key${topics.length > 1 ? "s" : ""}: ${topics.join(", ")}.` : "No wrapped keys are addressed to this browser.");
  } catch (e) { say(errorText(e)); }
}
// ---------- devicebasedauth.org ----------
const BROWSER_DBA = "subetha.browserDbaDevice";
const DBA_SDK_VERSION = "v1.4.0";
const THIS_BROWSER = SubEtha.protocol.browserName(navigator.userAgent) ?? "This browser";
$("thisDevName").value = THIS_BROWSER;
/** @type {any} */
let dbaLinkState = null;
async function loadDbaLink() {
  try { dbaLinkState = await client().dbaLink(); } catch (e) { $("dbaStatus").textContent = errorText(e); return null; }
  if (state.me) showWho(state.me = { ...state.me, dba_account: dbaLinkState.dba_account });
  $("dbaStatus").textContent = dbaLinkState.linked
    ? `Linked to devicebasedauth.org account ${dbaLinkState.dba_account} since ${when(dbaLinkState.linked_at)}.`
    : "Not linked yet. Devices enrolled at devicebasedauth.org can't use this account until you link it.";
  $("dbaLink").textContent = dbaLinkState.linked ? "Link another devicebasedauth.org account" : "Link devicebasedauth.org";
  $("dbaUnlink").hidden = !dbaLinkState.linked;
  $("addDevice").hidden = $("addDeviceSteps").hidden = !dbaLinkState.linked;
  $("addDeviceLinkFirst").hidden = dbaLinkState.linked;
  return dbaLinkState;
}
/** @param {string | null} code @param {string | null} oauthState @param {string | null} error */
export async function finishDbaLink(code, oauthState, error) {
  /** @param {string} t */
  const say = (t) => { $("dbaMsg").textContent = t; };
  try {
    if (!state.client) state.client = await makeClient();
    const r = error ? await client().request("POST", "/v1/dba/link/finish", { state: oauthState, error }) : await client().finishDbaLink(code ?? "", oauthState ?? "");
    say(r.replaced
      ? `Linked devicebasedauth.org account ${r.dba_account} in place of ${r.replaced}, which no longer opens this account.`
      : `Linked devicebasedauth.org account ${r.dba_account}.`);
  } catch (e) { say(errorText(e)); }
  loadDevices();
}
$("dbaLink").onclick = async () => {
  const now = dbaLinkState?.dba_account;
  if (now && !confirm(`This account has one devicebasedauth.org account at a time. Linking another takes the place of ${now}: signing in with ${now} no longer opens this account, its devices stop working here, and the new one pays. Go on?`)) return;
  $("dbaMsg").textContent = ""; // the last attempt's answer isn't this one's
  try { location.assign((await client().startDbaLink()).url); } catch (e) { $("dbaMsg").textContent = errorText(e); }
};
$("dbaUnlink").onclick = async () => {
  if (!confirm("Unlink devicebasedauth.org? Signing in with it no longer opens this account, and its devices and the signing keys they added stop working here. Linking it again brings back the devices, but not the keys. Make sure you have another way to sign in first.")) return;
  try { await client().unlinkDba(); $("dbaMsg").textContent = "Unlinked."; } catch (e) { $("dbaMsg").textContent = errorText(e); }
  loadDevices();
};
/** This browser's devicebasedauth.org device (the DBA browser SDK, loaded from the issuer). */
async function browserDba() {
  const link = dbaLinkState ?? (await loadDbaLink());
  if (!link?.linked) throw { code: "not_linked", message: "Link devicebasedauth.org first (above)." };
  const { DBA } = await import(`${link.issuer}/sdk/${DBA_SDK_VERSION}/dba.js`);
  const dba = new DBA({ origin: link.issuer, name: "subetha" });
  await dba.ready();
  return { dba, link };
}

$("thisDevEnroll").onclick = async () => {
  /** @param {string} t */
  const say = (t) => { $("thisDevMsg").textContent = t; };
  try {
    const name = $("thisDevName").value.trim() || THIS_BROWSER;
    const { dba, link } = await browserDba();
    if (!dba.credential || dba.expiresIn() <= 0) {
      say("Approve this browser in the devicebasedauth.org window…");
      await dba.enroll({ aud: [link.audience], grants: [{ actions: ["subetha:publish", "subetha:subscribe"] }], device: { name } });
    }
    const key = await SubEtha.protocol.generateDeviceKey();
    const r = await new SubEtha({ baseUrl: location.origin, dba }).attachDeviceKey(key, { name, capabilities: browserCapabilities() });
    store(BROWSER_SEED, SubEtha.protocol.base64urlEncode(key.seed));
    store(BROWSER_DBA, r.dba_device);
    state.client = await makeClient();
    say(`Enrolled ${key.deviceId}.`);
    loadDevices();
  } catch (e) { say(errorText(e)); }
};
$("thisDevLoadKeys").onclick = () => loadWrappedKeysForBrowser((t) => { $("thisDevMsg").textContent = t; });
$("keyLoadBrowser").onclick = () => loadWrappedKeysForBrowser((t) => { $("keyMsg").textContent = t; });
$("thisDevRevoke").onclick = async () => {
  if (!state.browserDeviceKey) return;
  if (!confirm("Revoke and forget this browser's device key?")) return;
  const id = state.browserDeviceKey.deviceId;
  await client().request("DELETE", `/v1/devices/${encodeURIComponent(id)}`).catch(() => {});
  const dbaId = load(BROWSER_DBA);
  if (dbaId) await client().request("DELETE", `/v1/devices/${encodeURIComponent(dbaId)}`).catch(() => {});
  // Revoke the browser's devicebasedauth.org credential too (free), then forget its key.
  await browserDba().then(({ dba }) => dba.revoke()).catch(() => {});
  store(BROWSER_SEED, null);
  store(BROWSER_DBA, null);
  state.client = await makeClient();
  $("thisDevMsg").textContent = "Revoked and forgotten.";
  loadDevices();
};

async function loadDevices() {
  loadClerkLink();
  loadDbaLink();
  const { devices } = await client().listDevices();
  renderThisBrowser(devices);
  /** @param {any} d */
  const devPolicy = (d) => [
    d.allow_transports?.length ? `allow: ${d.allow_transports.join(",")}` : "",
    d.deny_transports?.length ? `deny: ${d.deny_transports.join(",")}` : "",
  ].filter(Boolean).join(" · ");
  /** @param {any} d */
  const devStatus = (d) => d.revoked_at ? '<span class="bad">revoked</span>' : d.paused ? '<span class="bad">paused</span>' : '<span class="ok">active</span>';
  $("devRows").innerHTML = devices.map((/** @type {any} */ d) => {
    const pol = devPolicy(d);
    const actions = d.revoked_at ? "" : `<button class="secondary" data-devedit="${esc(d.id)}">Edit…</button> <button class="secondary" data-devpause="${esc(d.id)}" data-paused="${d.paused ? "1" : "0"}">${d.paused ? "Resume" : "Pause"}</button> <button class="secondary" data-devtr="${esc(d.id)}">Transports…</button> <button class="secondary" data-devrevoke="${esc(d.id)}">Revoke</button>`;
    return `<tr><td>${esc(d.name || "")}${state.browserDeviceKey?.deviceId === d.id && !d.revoked_at ? ' <span class="muted">(this browser)</span>' : ""}${pol ? `<br><small class="muted">${esc(pol)}</small>` : ""}</td><td><code title="${esc(d.id)}">${esc(d.id.slice(0, 14))}…</code></td><td>${esc((d.capabilities ?? []).join(", "))}</td><td>${esc(when(d.last_seen_at))}</td><td>${devStatus(d)}</td><td>${actions}</td></tr>`;
  }).join("") || `<tr><td colspan="6" class="muted">No devices yet.</td></tr>`;
  all("[data-devedit]").forEach((b) => b.onclick = async () => {
    const d = devices.find((/** @type {any} */ x) => x.id === b.dataset.devedit);
    if (!d) return;
    const name = prompt("Device name:", d.name || "");
    if (name === null) return;
    const caps = prompt("Device capabilities (comma-separated, e.g. ws,webpush,ble,audio,qr,lan):", (d.capabilities ?? []).join(","));
    if (caps === null) return;
    await client().updateDevice(d.id, { name: name.trim(), capabilities: listOf(caps) }).catch((e) => alert(errorText(e)));
    loadDevices();
  });
  all("[data-devpause]").forEach((b) => b.onclick = async () => {
    const paused = b.dataset.paused !== "1";
    await client().updateDevice(b.dataset.devpause, { paused }).catch((e) => alert(errorText(e)));
    loadDevices();
  });
  all("[data-devtr]").forEach((b) => b.onclick = async () => {
    const d = devices.find((/** @type {any} */ x) => x.id === b.dataset.devtr);
    const deny = prompt("Deny transports for this device (comma-separated, blank = none):", (d?.deny_transports ?? []).join(","));
    if (deny === null) return;
    const allow = prompt("Allow transports for this device (comma-separated, blank = all):", (d?.allow_transports ?? []).join(","));
    if (allow === null) return;
    await client().updateDevice(b.dataset.devtr, { deny_transports: transportsOrNull(deny), allow_transports: transportsOrNull(allow) }).catch((e) => alert(errorText(e)));
    loadDevices();
  });
  all("[data-devrevoke]").forEach((b) => b.onclick = async () => {
    if (!confirm("Revoke this device? It can no longer sign requests.")) return;
    await client().revokeDevice(b.dataset.devrevoke).catch((e) => alert(e.message));
    loadDevices();
  });
}

onTab("devices", loadDevices);
