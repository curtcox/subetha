// Web Push for this browser: ask, subscribe, and route the named topics to it.

const HOME_SCREEN = "Notifications don't work in a browser tab on iPhone and iPad. Tap Share → Add to Home Screen, then open SubEtha from the Home Screen and sign in there (it keeps its own sign-in). The button to turn them on is here.";

/** Why this browser can't take Web Push, or null when it can. */
export function unsupported(win = globalThis) {
  const nav = win.navigator;
  if ("serviceWorker" in nav && "PushManager" in win && "Notification" in win) return null;
  // iOS and iPadOS deliver Web Push only to web apps opened from the Home Screen.
  const ios = /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
  return ios && !nav.standalone ? HOME_SCREEN : "This browser doesn't support Web Push.";
}

// The relay lists every browser's address as "(browser)", so this browser keeps which endpoint is its own.
const KEY = "subetha.webpush";
function remembered(win, address) {
  try { const own = JSON.parse(win.localStorage.getItem(KEY)); return own?.address === address ? String(own.id) : null; } catch { return null; }
}
function remember(win, address, id) {
  try { win.localStorage.setItem(KEY, JSON.stringify({ address, id })); } catch { /* storage is off: the next press makes another endpoint */ }
}

/**
 * Subscribes `topics` to this browser and says how it went through `say`. Permission is asked before
 * anything is awaited: Safari shows the prompt only while it still counts as the answer to a tap,
 * and a request to the server first can use that up.
 */
export async function notifyThisBrowser({ topics, client, subscribeWebPush, say, win = globalThis }) {
  if (!topics.length) return say("Enter the topics to be notified about first, above.");
  const why = unsupported(win);
  if (why) return say(why);
  say("Waiting for you to allow notifications…");
  const permission = await win.Notification.requestPermission();
  if (permission === "denied") return say("Notifications are blocked for this site. Allow them in the browser's or phone's settings, then try again.");
  if (permission !== "granted") return say("Notifications weren't allowed. Press the button again and choose Allow.");
  say("Subscribing…");
  const cfg = await win.fetch("/v1/config").then((r) => r.json());
  if (!cfg.vapid_public_key) return say("Web Push isn't configured on this server.");
  const registration = await win.navigator.serviceWorker.register("/sw.js");
  await win.navigator.serviceWorker.ready;
  const address = await subscribeWebPush(registration, cfg.vapid_public_key);
  // Pressing it again (for another topic, or after a failure) reuses what is there.
  const { endpoints } = await client.listEndpoints();
  const endpoint = endpoints.find((e) => String(e.id) === remembered(win, address))
    ?? await client.request("POST", "/v1/endpoints", { kind: "webpush", address, name: win.navigator.userAgent.slice(0, 60) });
  remember(win, address, endpoint.id);
  const { subscriptions } = await client.listSubscriptions();
  for (const topic of topics) {
    if (subscriptions.some((s) => s.topic === topic && String(s.endpoint_id) === String(endpoint.id))) continue;
    await client.request("POST", "/v1/subscriptions", { topic, endpoint_id: endpoint.id });
  }
  say(`This browser will get push notifications for ${topics.join(", ")}.`);
}
