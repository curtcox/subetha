// The console's "Notify this browser" (^push-prompt-order).
import { describe, expect, it } from "vitest";
// @ts-expect-error plain browser module
import { notifyThisBrowser } from "../public/console/web-push.js";

function setup(over: { permission?: string; push?: boolean; nav?: object; endpoints?: object[]; subscriptions?: object[]; stored?: string } = {}) {
  const steps: string[] = [], said: string[] = [];
  const store = new Map<string, string>(over.stored ? [["subetha.webpush", over.stored]] : []);
  const win: Record<string, unknown> = {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    navigator: { userAgent: "Mozilla/5.0 (iPhone)", ...(over.push === false ? {} : { serviceWorker: { register: async () => { steps.push("register"); return {}; }, ready: Promise.resolve() } }), ...over.nav },
    fetch: async () => { steps.push("config"); return Response.json({ vapid_public_key: "key" }); },
    ...(over.push === false ? {} : { PushManager: class {}, Notification: { requestPermission: async () => { steps.push("ask"); return over.permission ?? "granted"; } } }),
  };
  const client = {
    listEndpoints: async () => ({ endpoints: over.endpoints ?? [] }),
    listSubscriptions: async () => ({ subscriptions: over.subscriptions ?? [] }),
    request: async (_method: string, path: string, body: { topic?: string }) => { steps.push(`${path} ${body.topic ?? ""}`.trim()); return { id: 7 }; },
  };
  const run = (...topics: string[]) => notifyThisBrowser({ topics, client, subscribeWebPush: async () => "address", say: (t: string) => said.push(t), win });
  return { run, steps, said, store };
}

describe("Notify this browser", () => {
  it("asks for permission during the tap, before any request", () => {
    const t = setup();
    void t.run("@alice/ops");
    // Nothing has been awaited yet, so this is still the tap's own task.
    expect(t.steps).toEqual(["ask"]);
  });

  it("then subscribes each topic to this browser", async () => {
    const t = setup();
    await t.run("@alice/ops", "@alice/door");
    expect(t.steps).toEqual(["ask", "config", "register", "/v1/endpoints", "/v1/subscriptions @alice/ops", "/v1/subscriptions @alice/door"]);
    expect(t.said.at(-1)).toBe("This browser will get push notifications for @alice/ops, @alice/door.");
  });

  it("reuses this browser's endpoint and subscriptions when pressed again", async () => {
    const first = setup();
    await first.run("@alice/ops");
    const stored = first.store.get("subetha.webpush")!;
    // The relay masks the address, so another browser of the account looks the same.
    const listed = [{ id: 3, kind: "webpush", address: "(browser)" }, { id: 7, kind: "webpush", address: "(browser)" }];
    const again = setup({ stored, endpoints: listed, subscriptions: [{ topic: "@alice/ops", endpoint_id: 7 }] });
    await again.run("@alice/ops", "@alice/door");
    expect(again.steps).toEqual(["ask", "config", "register", "/v1/subscriptions @alice/door"]);
    // Deleted on the relay since: make a new one.
    const gone = setup({ stored, endpoints: listed.slice(0, 1) });
    await gone.run("@alice/ops");
    expect(gone.steps).toContain("/v1/endpoints");
  });

  it("says what to do instead of claiming success", async () => {
    const none = setup();
    await none.run();
    expect(none.steps).toEqual([]);
    expect(none.said).toEqual([expect.stringContaining("Enter the topics")]);
    const tab = setup({ push: false });
    await tab.run("@alice/ops");
    expect(tab.said).toEqual([expect.stringContaining("Add to Home Screen")]);
    const denied = setup({ permission: "denied" });
    await denied.run("@alice/ops");
    expect(denied.steps).toEqual(["ask"]);
    expect(denied.said).toEqual([expect.stringContaining("settings")]);
  });
});
