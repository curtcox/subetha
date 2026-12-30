// What the console's modules share: who is signed in, the SDK client, and this browser's keys.
import { $, load, store, usd } from "./dom.js";

export const state = {
  /** The SDK client, or null when signed out. @type {ConsoleClient | null} */
  client: null,
  /** The account (GET /v1/account), or null. @type {any} */
  me: null,
  /** The live inbox's subscription, or null. @type {{ close(): void } | null} */
  sub: null,
  /** window.Clerk once it has loaded, or null. @type {any} */
  clerk: null,
  clerkSessionRejected: false,
  /** This browser's Ed25519 device key, or null. @type {any} */
  browserDeviceKey: null,
};

/** The signed-in SDK client. */
export function client() {
  if (!state.client) throw new Error("Not signed in");
  return state.client;
}

export async function getToken() {
  const token = load("subetha.token");
  if (token) return token;
  if (state.clerk?.session && !state.clerkSessionRejected) return state.clerk.session.getToken();
  return null;
}

// E2EE topic keys this console uses: topic → { kid, key (base64url) }. Kept in memory, and in
// local storage only when "Remember keys in this browser" is ticked.
const KEYRING = "subetha.topicKeys";
/** @type {Record<string, { kid: string; key: string }>} */
export const keyring = (() => { try { return JSON.parse(load(KEYRING) || "{}"); } catch { return {}; } })();
export const rememberKeys = () => load(KEYRING) !== null;
export function saveKeyring(remember = rememberKeys()) { store(KEYRING, remember ? JSON.stringify(keyring) : null); }
const topicKeysFor = () => Object.fromEntries(Object.entries(keyring).map(([t, k]) => [t, { kid: k.kid, key: SubEtha.protocol.base64urlDecode(k.key) }]));

// "This browser" as a device (PLAN §11): an Ed25519 seed in local storage.
export const BROWSER_SEED = "subetha.browserDeviceSeed";

async function loadBrowserDeviceKey() {
  const raw = load(BROWSER_SEED);
  if (!raw) return (state.browserDeviceKey = null);
  try {
    const seed = SubEtha.protocol.base64urlDecode(raw);
    if (seed.length !== 32) return (state.browserDeviceKey = null);
    return (state.browserDeviceKey = await SubEtha.protocol.deviceKeyFromSeed(seed));
  } catch {
    return (state.browserDeviceKey = null);
  }
}
export function browserCapabilities() {
  const caps = ["ws"];
  if ("PushManager" in window) caps.push("webpush");
  if ("AudioContext" in window || "webkitAudioContext" in window) caps.push("audio");
  if (navigator.mediaDevices) caps.push("qr");
  if ("bluetooth" in navigator) caps.push("ble");
  return caps;
}
export function syncBrowserDeviceControls() {
  $("pubSignWrap").hidden = !state.browserDeviceKey;
  if (!state.browserDeviceKey) $("pubSign").checked = false;
  $("keyLoadBrowser").hidden = !state.browserDeviceKey;
}

export async function makeClient() {
  const token = await getToken();
  await loadBrowserDeviceKey();
  syncBrowserDeviceControls();
  // Pass getToken as a dynamic provider so short-lived Clerk session JWTs refresh on every request & WS reconnect.
  return token ? new SubEtha({ baseUrl: location.origin, token: getToken, deviceKey: state.browserDeviceKey ?? undefined, topicKeys: topicKeysFor() }) : null;
}

/** Which account this browser is on, and which devicebasedauth.org account opens it.
 *  @param {{ handle?: string | null; former_handle?: string | null; id: string; dba_account?: string | null }} account */
export function showWho({ handle, former_handle: former, id, dba_account: dba }) {
  $("who").textContent = handle ? `@${handle}` : former ? `${id} (was @${former})` : id;
  $("whoDba").textContent = dba ? `devicebasedauth.org ${dba}` : "";
  $("whoDba").hidden = !dba;
}

// Available balance, plus what's held: open reservations and the credit leases topics draw on (PLAN §7).
/** @param {{ balance_usd_micros: number; reserved_usd_micros?: number }} a */
export function showBalance(a) {
  $("bal").textContent = usd(a.balance_usd_micros);
  const held = a.reserved_usd_micros ?? 0;
  $("held").hidden = !held;
  $("held").textContent = held ? ` + ${usd(held)} held` : "";
}
