// Notification routing in SubEtha Chat: the viewer's own endpoints, and which of them their
// workspace inbox topic goes to, including Web Push on this browser.
import { browserPushEndpoint, turnOffBrowserPush, turnOnBrowserPush } from "@subetha/sdk";
import { relayOrigin } from "../relay.ts";
import { fail, inboxTopic, relay, say } from "./state.ts";

export interface EndpointRow { id: string; kind: string; address: string; verified: boolean; here: boolean }
export interface InboxRoute { id: string; endpoint_id: string; after_s: number; min_priority: number | null; paused: boolean }

/** The viewer's endpoints and which of them their inbox goes to. */
export async function loadRouting(): Promise<{ endpoints: EndpointRow[]; routes: InboxRoute[] } | null> {
  const se = relay();
  if (!se) return null;
  const topic = inboxTopic.value;
  const [eps, subs, here] = await Promise.all([se.listEndpoints(), se.listSubscriptions(), browserPushEndpoint()]);
  return {
    endpoints: eps.endpoints.map((e) => ({ id: String(e.id), kind: String(e.kind), address: String(e.address ?? ""), verified: !!e.verified_at || e.verified === true, here: String(e.id) === here })),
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

/** Sends the viewer's chat inbox to this browser by Web Push. */
export async function enableBrowserPush(): Promise<{ on: boolean; message: string }> {
  const client = relay();
  const topic = inboxTopic.value;
  if (!client || !topic) return { on: false, message: "Open a workspace first." };
  try {
    const r = await turnOnBrowserPush({ client, app: "SubEtha Chat", relay: relayOrigin, topics: [{ topic, after_s: 0, min_priority: 4 }] });
    return r.on ? { on: true, message: "Browser push is on for this device." } : r;
  } catch (e) {
    fail(e);
    return { on: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/** Stops sending the viewer's chat inbox to this browser. */
export async function disableBrowserPush(): Promise<boolean> {
  const client = relay();
  if (!client) return false;
  try { await turnOffBrowserPush({ client, topic: inboxTopic.value! }); return true; } catch (e) { fail(e); return false; }
}
