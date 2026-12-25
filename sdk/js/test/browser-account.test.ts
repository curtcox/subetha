// What a browser keeps for an account stays with it when another signs in (^md-signout).
import { describe, expect, it } from "vitest";
import { enterBrowserAccount, leaveBrowserAccount } from "../src/browser-account.ts";
import { turnOnBrowserPush } from "../src/browser-push.ts";

type Win = NonNullable<Parameters<typeof leaveBrowserAccount>[1]>;

function browser(entries: Record<string, string> = {}) {
  const store = new Map(Object.entries(entries));
  let sub: object | null = null;
  const pushManager = {
    getSubscription: async () => sub,
    subscribe: async () => (sub = { toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "pk", auth: "au" } }), unsubscribe: async () => { sub = null; return true; } }),
  };
  const win = {
    localStorage: {
      get length() { return store.size; }, key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
    },
    navigator: { userAgent: "Test", serviceWorker: { register: async () => ({ pushManager }), getRegistration: async () => ({ pushManager }), ready: Promise.resolve() } },
    fetch: async () => Response.json({ vapid_public_key: "a2V5" }),
    PushManager: class {}, Notification: { requestPermission: async () => "granted" },
  } as unknown as Win;
  /** What a page would find, without what is set aside. */
  const seen = () => Object.fromEntries([...store].filter(([k]) => !k.startsWith("subetha.kept.") && k !== "subetha.account"));
  return { win, store, seen, pushes: () => sub !== null };
}
const deleted: string[] = [];
let ended = 0;
const client = {
  endSignin: async () => { ended++; },
  createEndpoint: async () => ({ id: "ep_1" }), deleteEndpoint: async (id: string) => { deleted.push(id); },
  listSubscriptions: async () => ({ subscriptions: [] }), createSubscription: async () => ({}), deleteSubscription: async () => ({}),
};
const ALICE = { "subetha.topicKeys": "{alice}", "subetha.chat.outbox": "[unsent]", "subetha.chat.draft:room": "hi" };
const SHARED = { "subetha.chat.locale": "de", "another.app": "x" };

describe("accounts in one browser", () => {
  it("keeps what is there for the account that is signed in", async () => {
    const b = browser({ ...ALICE, ...SHARED });
    expect(await enterBrowserAccount("acct_alice", b.win)).toBe(false);
    expect(await enterBrowserAccount("acct_alice", b.win)).toBe(false);
    expect(b.seen()).toEqual({ ...ALICE, ...SHARED });
  });

  it("shows the next account nothing of the last, and gives it back", async () => {
    const b = browser({ ...ALICE, ...SHARED });
    await enterBrowserAccount("acct_alice", b.win);
    await leaveBrowserAccount(null, b.win);
    expect(b.seen()).toEqual(SHARED);
    expect(await enterBrowserAccount("acct_bob", b.win)).toBe(false); // nothing for a new account to read again
    b.win.localStorage.setItem("subetha.topicKeys", "{bob}");
    await leaveBrowserAccount(null, b.win);
    expect(await enterBrowserAccount("acct_alice", b.win)).toBe(true);
    expect(b.seen()).toEqual({ ...ALICE, ...SHARED });
    // Bob comes without Alice signing out: her session had expired.
    expect(await enterBrowserAccount("acct_bob", b.win)).toBe(true);
    expect(b.seen()).toEqual({ "subetha.topicKeys": "{bob}", ...SHARED });
  });

  it("ends push to this browser, signed out or not", async () => {
    for (const signsOut of [true, false]) {
      const b = browser();
      await enterBrowserAccount("acct_alice", b.win);
      await turnOnBrowserPush({ client, topics: [{ topic: "@alice/ops" }], win: b.win });
      expect(b.pushes()).toBe(true);
      deleted.length = 0;
      if (signsOut) await leaveBrowserAccount(client, b.win);
      await enterBrowserAccount("acct_bob", b.win);
      expect(b.pushes()).toBe(false);
      expect(deleted).toEqual(signsOut ? ["ep_1"] : []); // Bob's session can't delete it; the push service reports it gone
      expect(b.seen()).toEqual({});
    }
  });

  it("does without storage", async () => {
    const off = () => { throw new Error("storage is off"); };
    const win = { ...browser().win, localStorage: { length: 0, key: off, getItem: off, setItem: off, removeItem: off } } as unknown as Win;
    expect(await enterBrowserAccount("acct_alice", win)).toBe(false);
    await leaveBrowserAccount(null, win);
  });
});
