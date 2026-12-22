// Notification routing in SubEtha Chat: the viewer's own endpoints, and which of them their
// workspace inbox topic goes to, including Web Push on this browser.
import { subscribeWebPush } from "@subetha/sdk";
import { fail, inboxTopic, relay, say } from "./state.ts";

export interface EndpointRow { id: string; kind: string; address: string; verified: boolean }
export interface InboxRoute { id: string; endpoint_id: string; after_s: number; min_priority: number | null; paused: boolean }

/** The viewer's endpoints and which of them their inbox goes to. */
export async function loadRouting(): Promise<{ endpoints: EndpointRow[]; routes: InboxRoute[] } | null> {
  const se = relay();
  if (!se) return null;
  const topic = inboxTopic.value;
  const [eps, subs] = await Promise.all([se.listEndpoints(), se.listSubscriptions()]);
  return {
    endpoints: eps.endpoints.map((e) => ({ id: String(e.id), kind: String(e.kind), address: String(e.address ?? ""), verified: !!e.verified_at || e.verified === true })),
    routes: subs.subscriptions.filter((x) => x.topic === topic).map((x) => ({ id: String(x.id), endpoint_id: String(x.endpoint_id), after_s: Number(x.after_s ?? 0), min_priority: (x.min_priority as number | null) ?? null, paused: !!x.paused })),
  };
}

/** Routes the inbox to an endpoint: after `afterS` seconds unread, for notifications of at least `minPriority`. */
export async function routeInbox(endpointId: string, afterS: number, minPriority: number | null): Promise<boolean> {
  const se = relay();
  const topic = inboxTopic.value;
  if (!se || !topic) return false;
  try {
    await se.createSubscription({ topic, endpoint_id: endpointId, after_s: afterS, min_priority: minPriority });
    say("Notifications routed");
    return true;
  } catch (e) { fail(e); return false; }
}

export async function unrouteInbox(id: string): Promise<boolean> {
  const se = relay();
  if (!se) return false;
  try { await se.deleteSubscription(id); return true; } catch (e) { fail(e); return false; }
}

/**
 * Enables Web Push on this browser directly from inside SubEtha Chat: registers `/sw.js`,
 * subscribes with the relay's VAPID key, creates the `webpush` endpoint, and routes the viewer's
 * chat inbox topic to it.
 */
export async function enableBrowserPush(): Promise<{ ok: boolean; message: string }> {
  const se = relay();
  const topic = inboxTopic.value;
  if (!se || !topic) return { ok: false, message: "Open a workspace first." };
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      const ios = typeof navigator !== "undefined" && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
      const standalone = typeof navigator !== "undefined" && Boolean((navigator as { standalone?: boolean }).standalone);
      return {
        ok: false,
        message: ios && !standalone
          ? "On iPhone and iPad, add SubEtha Chat to the Home Screen (Share → Add to Home Screen), open it from there, and try again."
          : "This browser doesn't support Web Push.",
      };
    }
    // Before any other await: Safari shows the prompt only while it still answers the tap.
    if ((await Notification.requestPermission()) !== "granted") {
      return { ok: false, message: "Notification permission was not granted." };
    }
    const cfg = await fetch("/v1/config").then((r) => r.json()) as { vapid_public_key?: string };
    if (!cfg.vapid_public_key) return { ok: false, message: "Web Push isn't configured on this server." };
    const reg = await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    const address = await subscribeWebPush(reg, cfg.vapid_public_key);
    const existing = await se.listEndpoints();
    const match = existing.endpoints.find((e) => e.kind === "webpush" && e.address === address);
    const ep = match ?? await se.request<{ id: string }>("POST", "/v1/endpoints", {
      kind: "webpush",
      address,
      name: `Chat (${navigator.userAgent.slice(0, 50)})`,
    });
    const epId = String(ep.id);
    const subs = await se.listSubscriptions();
    if (!subs.subscriptions.some((s) => s.topic === topic && String(s.endpoint_id) === epId)) {
      await se.createSubscription({ topic, endpoint_id: epId, after_s: 0, min_priority: 4 });
    }
    say("Browser push enabled for this device");
    return { ok: true, message: "Browser push is on for this device." };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    say(msg, true);
    return { ok: false, message: msg };
  }
}

/** Disables browser push routing for this workspace inbox (and unsubscribes PushManager if present). */
export async function disableBrowserPush(routeId: string): Promise<boolean> {
  const ok = await unrouteInbox(routeId);
  if (ok) {
    try {
      const reg = typeof navigator !== "undefined" && "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration("/sw.js") : undefined;
      const sub = await reg?.pushManager.getSubscription();
      await sub?.unsubscribe();
    } catch { /* best-effort browser unsubscribe */ }
    say("Browser push turned off for this device");
  }
  return ok;
}
