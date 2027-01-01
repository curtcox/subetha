// Web Push for the browser a page runs in: ask, subscribe, send topics to it, and stop. Where the
// console and chat share an origin, they share one push subscription and one endpoint for it.
import { browserName } from "./protocol/browser-name.ts";
import { type ServiceWorkerRegistrationLike, subscriptionAddress, subscribeWebPush } from "./webpush.ts";

type Rows<K extends string> = Promise<{ [P in K]: Record<string, unknown>[] }>;
/** The calls of a SubEtha client that this needs. */
export interface PushClient {
  createEndpoint(body: { kind: string; address: string; name?: string }): Promise<Record<string, unknown>>;
  deleteEndpoint(id: string): Promise<unknown>;
  listSubscriptions(): Rows<"subscriptions">;
  createSubscription(body: BrowserPushTopic & { endpoint_id: string }): Promise<unknown>;
  deleteSubscription(id: string): Promise<unknown>;
}
/** The parts of `window` this needs, so the SDK type-checks outside the DOM. */
export interface PushWindow {
  navigator: {
    userAgent: string; platform?: string; maxTouchPoints?: number; standalone?: boolean;
    serviceWorker?: { register(url: string): Promise<ServiceWorkerRegistrationLike>; getRegistration(url: string): Promise<ServiceWorkerRegistrationLike | undefined>; ready: Promise<unknown> };
  };
  PushManager?: unknown;
  Notification?: { requestPermission(): Promise<string> };
  localStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
  fetch(url: string): Promise<{ json(): Promise<unknown> }>;
}
export interface BrowserPushTopic { topic: string; after_s?: number; min_priority?: number | null }

const WORKER = "/sw.js";
const KEY = "subetha.webpush";
const page = () => globalThis as unknown as PushWindow;

/** Why this browser can't take Web Push, or null when it can. */
export function browserPushProblem(app = "SubEtha", win = page()): string | null {
  const nav = win.navigator;
  if (nav.serviceWorker && "PushManager" in win && "Notification" in win) return null;
  // iOS and iPadOS deliver Web Push only to web apps opened from the Home Screen.
  const ios = /iPad|iPhone|iPod/.test(nav.userAgent) || (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
  return ios && !nav.standalone
    ? `Notifications don't work in a browser tab on iPhone and iPad. Tap Share → Add to Home Screen, then open ${app} from the Home Screen, sign in there (it keeps its own sign-in) and turn them on.`
    : "This browser doesn't support Web Push.";
}

/**
 * Sends `topics` to this browser. Permission is asked before anything is awaited: Safari shows the
 * prompt only while it still counts as the answer to a tap, and a request to the server first can
 * use that up. Doing it again adds only what is missing: the relay gives a push subscription it
 * knows its endpoint back. `relay` is the relay's origin, for a page it doesn't serve; such a page
 * needs the relay's service worker (/sw.js) at its own root.
 */
export async function turnOnBrowserPush({ client, topics, app = "SubEtha", relay = "", onStep = () => {}, win = page() }: {
  client: PushClient; topics: BrowserPushTopic[]; app?: string; relay?: string; onStep?: (text: string) => void; win?: PushWindow;
}): Promise<{ on: boolean; message: string }> {
  const off = (message: string) => ({ on: false, message });
  const why = browserPushProblem(app, win);
  if (why) return off(why);
  onStep("Waiting for you to allow notifications…");
  const permission = await win.Notification!.requestPermission();
  if (permission === "denied") return off("Notifications are blocked for this site. Allow them in the browser's or phone's settings, then try again.");
  if (permission !== "granted") return off("Notifications weren't allowed. Press the button again and choose Allow.");
  onStep("Subscribing…");
  const cfg = await win.fetch(`${relay}/v1/config`).then((r) => r.json()) as { vapid_public_key?: string };
  if (!cfg.vapid_public_key) return off("Web Push isn't configured on this server.");
  const registration = await win.navigator.serviceWorker!.register(WORKER);
  await win.navigator.serviceWorker!.ready;
  const address = await subscribeWebPush(registration, cfg.vapid_public_key);
  const id = String((await client.createEndpoint({ kind: "webpush", address, name: browserName(win.navigator.userAgent) ?? "Browser" })).id);
  try { win.localStorage.setItem(KEY, JSON.stringify({ address, id })); } catch { /* storage is off: it works, but shows as off */ }
  const { subscriptions } = await client.listSubscriptions();
  for (const t of topics) {
    if (subscriptions.some((s) => s.topic === t.topic && String(s.endpoint_id) === id)) continue;
    await client.createSubscription({ ...t, endpoint_id: id });
  }
  return { on: true, message: `This browser will get push notifications for ${topics.map((t) => t.topic).join(", ")}.` };
}

const pushSubscription = async (win: PushWindow) =>
  (await win.navigator.serviceWorker?.getRegistration(WORKER))?.pushManager.getSubscription() ?? null;

/**
 * This browser's own endpoint, or null when push is off here. The relay lists every browser's
 * address as "(browser)", so the browser keeps which one is its own.
 */
export async function browserPushEndpoint(win = page()): Promise<string | null> {
  try {
    const own = JSON.parse(win.localStorage.getItem(KEY) ?? "null") as { address: string; id: string } | null;
    const sub = own && await pushSubscription(win);
    return sub && subscriptionAddress(sub) === own.address ? own.id : null;
  } catch { return null; }
}

/**
 * Stops sending `topic` to this browser. Other topics sent here, by the console or chat, carry on;
 * after the last one the endpoint and the browser's push subscription go too.
 */
export async function turnOffBrowserPush({ client, topic, win = page() }: { client: PushClient; topic: string; win?: PushWindow }): Promise<void> {
  const id = await browserPushEndpoint(win);
  if (!id) return;
  const own = (await client.listSubscriptions()).subscriptions.filter((s) => String(s.endpoint_id) === id);
  if (!own.some((s) => s.topic === topic)) return; // never this account's, or already off
  for (const s of own) if (s.topic === topic) await client.deleteSubscription(String(s.id));
  if (own.some((s) => s.topic !== topic)) return;
  // An app's session sees only its own topics: the relay refuses it an endpoint that is the account's,
  // which the console still sends other topics to.
  try { await client.deleteEndpoint(id); }
  catch (e) { if ((e as { status?: number }).status === 403) return; }
  await endBrowserPush(null, win);
}

/**
 * Stops every push to this browser. Ending the push subscription is enough by itself (the push
 * service then tells the relay it is gone); with the account's client the endpoint goes at once.
 */
export async function endBrowserPush(client: PushClient | null, win = page()): Promise<void> {
  const id = await browserPushEndpoint(win);
  if (!id) return;
  try {
    await (await pushSubscription(win))?.unsubscribe();
    win.localStorage.removeItem(KEY);
    await client?.deleteEndpoint(id);
  } catch { /* the relay retires it at the next push */ }
}
