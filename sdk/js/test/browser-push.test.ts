// Web Push for the browser a page runs in, as the console and chat turn it on and off
// (^push-prompt-order, ^chat-push-duplicate).
import { describe, expect, it } from "vitest";
import { browserPushEndpoint, browserPushProblem, turnOffBrowserPush, turnOnBrowserPush } from "../src/browser-push.ts";

type Win = NonNullable<Parameters<typeof browserPushEndpoint>[0]>;

/** One account at a relay that gives a push subscription it knows its endpoint back. */
function account() {
  const endpoints: { id: string; address: string }[] = [];
  let subscriptions: { id: string; topic: string; endpoint_id: string }[] = [];
  let n = 0;
  const client = {
    createEndpoint: async ({ address }: { address: string }) => {
      const known = endpoints.find((e) => e.address === address);
      if (known) return known;
      const made = { id: `ep_${++n}`, address };
      endpoints.push(made);
      return made;
    },
    deleteEndpoint: async (id: string) => { endpoints.splice(endpoints.findIndex((e) => e.id === id), 1); subscriptions = subscriptions.filter((s) => s.endpoint_id !== id); },
    listSubscriptions: async () => ({ subscriptions }),
    createSubscription: async (s: { topic: string; endpoint_id: string }) => { subscriptions = [...subscriptions, { id: `sub_${++n}`, ...s }]; },
    deleteSubscription: async (id: string) => { subscriptions = subscriptions.filter((s) => s.id !== id); },
  };
  return { client, endpoints, routes: () => subscriptions.map((s) => `${s.topic} → ${s.endpoint_id}`) };
}

let browsers = 0;
function browser(over: { permission?: string; push?: boolean; nav?: object; storage?: boolean } = {}) {
  const steps: string[] = [];
  const store = new Map<string, string>();
  const name = `browser${++browsers}`;
  let made = 0, sub: object | null = null;
  const pushManager = {
    getSubscription: async () => sub,
    subscribe: async () => {
      const endpoint = `https://push.example/${name}/${++made}`;
      return sub = { toJSON: () => ({ endpoint, keys: { p256dh: "pk", auth: "au" } }), unsubscribe: async () => { sub = null; return true; } };
    },
  };
  const serviceWorker = { register: async () => { steps.push("register"); return { pushManager }; }, getRegistration: async () => ({ pushManager }), ready: Promise.resolve() };
  const win = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null, removeItem: (k: string) => void store.delete(k),
      setItem: (k: string, v: string) => { if (over.storage === false) throw new Error("storage is off"); store.set(k, v); },
    },
    navigator: { userAgent: "Mozilla/5.0 (iPhone)", ...(over.push === false ? {} : { serviceWorker }), ...over.nav },
    fetch: async (u: string) => { steps.push(u === "/v1/config" ? "config" : `config at ${u}`); return Response.json({ vapid_public_key: "a2V5" }); },
    ...(over.push === false ? {} : { PushManager: class {}, Notification: { requestPermission: async () => { steps.push("ask"); return over.permission ?? "granted"; } } }),
  } as unknown as Win;
  return { win, steps };
}
const topics = (...names: string[]) => names.map((topic) => ({ topic }));

describe("Web Push in this browser", () => {
  it("asks for permission during the tap, before any request", () => {
    const { win, steps } = browser();
    void turnOnBrowserPush({ client: account().client, topics: topics("@alice/ops"), win });
    // Nothing has been awaited yet, so this is still the tap's own task.
    expect(steps).toEqual(["ask"]);
  });

  it("sends each topic to this browser, once however often it is turned on", async () => {
    const a = account();
    const { win, steps } = browser();
    const r = await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops", "@alice/door"), win });
    expect(steps).toEqual(["ask", "config", "register"]);
    expect(r).toEqual({ on: true, message: "This browser will get push notifications for @alice/ops, @alice/door." });
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops", "@alice/inbox"), win });
    expect(a.routes()).toEqual(["@alice/ops → ep_1", "@alice/door → ep_1", "@alice/inbox → ep_1"]);
    expect(await browserPushEndpoint(win)).toBe("ep_1");
  });

  it("asks the relay for its push key when the page is on another origin", async () => {
    const { win, steps } = browser();
    expect((await turnOnBrowserPush({ client: account().client, topics: topics("@alice/ops"), relay: "https://relay.test", win })).on).toBe(true);
    expect(steps).toEqual(["ask", "config at https://relay.test/v1/config", "register"]);
  });

  it("works without storage, and still makes one endpoint", async () => {
    const a = account();
    const { win } = browser({ storage: false });
    for (let i = 0; i < 2; i++) expect((await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops"), win })).on).toBe(true);
    expect(a.routes()).toEqual(["@alice/ops → ep_1"]);
  });

  it("keeps two browsers of an account apart, and turning one off leaves the other", async () => {
    const a = account();
    const laptop = browser(), phone = browser();
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/inbox"), win: laptop.win });
    expect(await browserPushEndpoint(phone.win)).toBeNull();
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/inbox"), win: phone.win });
    expect(a.endpoints).toHaveLength(2);
    const phoneEndpoint = await browserPushEndpoint(phone.win);
    await turnOffBrowserPush({ client: a.client, topic: "@alice/inbox", win: laptop.win });
    expect(a.endpoints.map((e) => e.id)).toEqual([phoneEndpoint]);
    expect(await browserPushEndpoint(laptop.win)).toBeNull();
  });

  it("turning one topic off leaves the others, and the last one ends the push subscription", async () => {
    const a = account();
    const { win } = browser();
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops", "@alice/inbox"), win });
    await turnOffBrowserPush({ client: a.client, topic: "@alice/inbox", win });
    expect(a.routes()).toEqual(["@alice/ops → ep_1"]);
    expect(await browserPushEndpoint(win)).toBe("ep_1");
    await turnOffBrowserPush({ client: a.client, topic: "@alice/ops", win });
    expect(a.endpoints).toEqual([]);
    expect(await win.navigator.serviceWorker!.getRegistration("/sw.js").then((r) => r!.pushManager.getSubscription())).toBeNull();
    // Off already, or signed in as someone else: nothing to do.
    await turnOffBrowserPush({ client: a.client, topic: "@alice/ops", win });
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops"), win });
    await turnOffBrowserPush({ client: account().client, topic: "@bob/inbox", win });
    expect(a.endpoints).toHaveLength(1);
  });

  it("an app that may not delete the endpoint leaves the browser's push to what else uses it", async () => {
    const a = account();
    const { win } = browser();
    await turnOnBrowserPush({ client: a.client, topics: topics("@alice/ops", "@alice/inbox"), win });
    // An app's session sees its own topic only, and the endpoint is the account's.
    const app = { ...a.client,
      listSubscriptions: async () => ({ subscriptions: (await a.client.listSubscriptions()).subscriptions.filter((s) => s.topic === "@alice/inbox") }),
      deleteEndpoint: async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); } };
    await turnOffBrowserPush({ client: app, topic: "@alice/inbox", win });
    expect(a.routes()).toEqual(["@alice/ops → ep_1"]);
    expect(await browserPushEndpoint(win)).toBe("ep_1");
  });

  it("says what to do instead of claiming success", async () => {
    const tab = browser({ push: false });
    expect(browserPushProblem("SubEtha Chat", tab.win)).toContain("Add to Home Screen, then open SubEtha Chat");
    expect(await turnOnBrowserPush({ client: account().client, topics: topics("@alice/ops"), win: tab.win })).toEqual({ on: false, message: expect.stringContaining("Add to Home Screen") });
    expect(browserPushProblem("SubEtha", browser({ push: false, nav: { userAgent: "Old" } }).win)).toBe("This browser doesn't support Web Push.");
    const denied = browser({ permission: "denied" });
    expect(await turnOnBrowserPush({ client: account().client, topics: topics("@alice/ops"), win: denied.win })).toEqual({ on: false, message: expect.stringContaining("settings") });
    expect(denied.steps).toEqual(["ask"]);
  });
});
