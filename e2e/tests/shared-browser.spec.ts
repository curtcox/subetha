// Several accounts in one browser, and one account in several: signing out ends it here only, and
// the next account sees nothing of the last (^md-signout, ^md-push).
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { accountOf, CHAT_SESSION, chatSession, createNewAccount, device, pickHandle, signInWithClerk, signInWithDba, unique } from "./people.ts";

/**
 * Browsers under test have no push service: a push subscription of its own for each. The service
 * worker is a stand-in too, since WebKit pages with a real one get past page.route (clerk-browser.ts).
 */
const withPush = (page: Page) => page.addInitScript((id) => {
  const KEY = "test.push"; // outside "subetha.", as the browser's own state is
  const sub = (n: string) => ({
    toJSON: () => ({ endpoint: `https://push.example.com/${id}/${n}`, keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM", auth: "tBHItJI5svbpez7KI4CCXg" } }),
    unsubscribe: async () => { localStorage.removeItem(KEY); return true; },
  });
  const pushManager = {
    getSubscription: async () => { const n = localStorage.getItem(KEY); return n ? sub(n) : null; },
    subscribe: async () => { const n = String(Date.now()); localStorage.setItem(KEY, n); return sub(n); },
  };
  const registration = { pushManager };
  const serviceWorker = { register: async () => registration, getRegistration: async () => registration, ready: Promise.resolve(registration) };
  Object.defineProperty(navigator, "serviceWorker", { get: () => serviceWorker });
  Object.assign(window, { PushManager: class {}, Notification: { permission: "granted", requestPermission: async () => "granted" } });
}, unique("browser"));

const notify = async (page: Page, topic: string) => {
  await page.locator("#subTopic").fill(topic);
  await page.locator("#pushBtn").click();
  await expect(page.locator("#pushMsg")).toContainText(`This browser will get push notifications for ${topic}`);
};
const browsersOf = async (request: APIRequestContext, token: string) =>
  ((await (await request.get("/v1/endpoints", { headers: auth(token) })).json()) as { endpoints: { kind: string }[] }).endpoints.filter((e) => e.kind === "webpush").length;
const tokenOf = (page: Page) => page.evaluate(() => (localStorage.getItem("subetha.token") ?? sessionStorage.getItem("test.clerk.token"))!);

for (const way of ["devicebasedauth.org", "Google or GitHub", "an API token"] as const) {
  test(`with ${way}: signing out ends it on this device only, and the next account sees nothing of it`, async ({ browser, request }) => {
    /** Two people, each with a way to sign in here. */
    const person = async (name: string) => {
      const dba = `acct_${unique(name)}`, user = `user_${unique(name)}`, handle = unique(name);
      const token = way === "an API token" ? (await bootstrap(request)).token : null;
      let known = !!token;
      return async (page: Page) => {
        if (token) {
          await page.locator("#moreSignins summary").click();
          await page.locator("#tokenInput").fill(token);
          await page.locator("#tokenBtn").click();
        } else if (way === "devicebasedauth.org") {
          await page.context().addCookies([{ name: "e2e_dba", value: dba, domain: "localhost", path: "/" }]);
          await signInWithDba(page);
        } else await signInWithClerk(page, request, user);
        if (!known) { await createNewAccount(page); await pickHandle(page, handle); known = true; }
        await expect(page.locator("#who")).toHaveText(/^@/);
      };
    };
    const alice = await person("alice"), bob = await person("bob");
    const open = async () => {
      const page = await device(browser, way === "Google or GitHub" ? { clerk: "either" } : {});
      await withPush(page);
      await page.reload();
      return page;
    };

    const shared = await open(), laptop = await open();
    await alice(shared);
    await alice(laptop);
    const topic = `${await shared.locator("#who").textContent()}/ops`;
    const aliceToken = await tokenOf(laptop);
    expect((await request.put(`/v1/topics/${topic}`, { headers: auth(aliceToken), data: { policy: {} } })).ok()).toBe(true);
    await notify(shared, topic);
    await notify(laptop, topic);
    await notify(shared, topic); // pressed again: still one for this browser
    expect(await browsersOf(request, aliceToken)).toBe(2);
    await shared.locator('#tabs button[data-tab="topics"]').click();
    // The lists above are still loading, and can move the button from under a click.
    await expect(async () => {
      await shared.locator("#keyAddTopic").fill(topic);
      await shared.locator("#keyAddKid").fill("k-alice");
      await shared.locator("#keyAddKey").fill("A".repeat(43));
      await shared.locator("#keyAdd").click();
      await expect(shared.locator("#localKeyRows")).toContainText("k-alice", { timeout: 1000 });
    }).toPass();
    await shared.locator("#keyRemember").check();

    const sharedToken = await tokenOf(shared);
    await shared.locator("#signout").click();
    await expect(shared.locator("#signin")).toBeVisible();
    // A copy of the session is no use after it signs out. A pasted API token still is.
    if (way !== "Google or GitHub") expect((await request.get("/v1/account", { headers: auth(sharedToken) })).status()).toBe(way === "an API token" ? 200 : 401);
    await shared.reload();
    await expect(shared.locator("#signin")).toBeVisible();
    await expect(shared.locator("#app")).toBeHidden();
    // The other device is as it was, and only it gets pushes now.
    await laptop.reload();
    await expect(laptop.locator("#who")).toHaveText(topic.split("/")[0]!);
    expect(await browsersOf(request, aliceToken)).toBe(1);

    await bob(shared);
    expect((await accountOf(shared, request)).id).not.toBe((await accountOf(laptop, request)).id);
    await shared.locator('#tabs button[data-tab="topics"]').click();
    await expect(shared.locator("#localKeyRows")).toHaveText("No keys in this browser.");
    await expect(shared.locator('[data-panel="topics"]')).not.toContainText(topic);
    expect(await shared.evaluate(() => localStorage.getItem("test.push"))).toBeNull();
    await shared.locator("#signout").click();
    await expect(shared.locator("#signin")).toBeVisible();

    // What she kept here is still hers.
    await alice(shared);
    await shared.locator('#tabs button[data-tab="topics"]').click();
    await expect(shared.locator("#localKeyRows")).toContainText("k-alice");
  });
}

test("chat: signing out comes back signed out, and an expired session's drafts and unsent messages don't pass to the next account", async ({ page, request }) => {
  const alice = await bootstrap(request, 1), bob = await bootstrap(request, 1);
  const put = (entries: Record<string, string>) => page.evaluate((e) => { for (const [k, v] of Object.entries(e)) localStorage.setItem(k, v); }, entries);
  const get = (key: string) => page.evaluate((k) => localStorage.getItem(k), key).catch(() => "reloading");
  await page.goto("/chat/");
  await put({ [CHAT_SESSION]: await chatSession(request, alice.token, "chat") });
  await page.reload();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await put({ "subetha.chat.draft:room": "for Alice's team", "subetha.chat.outbox": "[]" });
  // Bob signs in without Alice having signed out.
  await put({ [CHAT_SESSION]: await chatSession(request, bob.token, "chat") });
  await page.reload();
  await expect.poll(() => get("subetha.account")).toBe(bob.account_id);
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect.poll(() => get("subetha.chat.draft:room")).toBeNull();
  await expect.poll(() => get("subetha.chat.outbox")).toBeNull();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect.poll(() => get(CHAT_SESSION)).toBeNull();
  await expect(page).toHaveURL(`${BASE}/chat/`);
  await expect(page.locator("#consoleSignin")).toBeVisible();
  await put({ [CHAT_SESSION]: await chatSession(request, alice.token, "chat") });
  await page.reload();
  await expect.poll(() => get("subetha.chat.draft:room")).toBe("for Alice's team");
});
