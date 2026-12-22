import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import { auth, BASE, bootstrap } from "./helpers.ts";

const CLERK = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 4}`;
const KEY = `pk_test_${Buffer.from("clerk.e2e$").toString("base64")}`;
const sessionToken = async (request: APIRequestContext, sub: string) => {
  const r = await request.post(`${CLERK}/test/session`, { data: { sub, azp: BASE, jti: crypto.randomUUID() } });
  return ((await r.json()) as { token: string }).token;
};

async function clerkBrowser(page: Page, token: string | null, failure?: "script" | "load") {
  await page.route("**/v1/config", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), clerk_publishable_key: KEY, clerk_signup_mode: "restricted" } });
  });
  await page.route("https://clerk.e2e/**", async (route) => {
    if (failure === "script") return route.abort();
    await route.fulfill({ contentType: "text/javascript", body: "/* Clerk browser API supplied by the test fixture */" });
  });
  await page.addInitScript(({ token, failure }) => {
    const w = window as any;
    let listener: (value: any) => void;
    const current = () => sessionStorage.getItem("test.clerk.token");
    if (sessionStorage.getItem("test.clerk.initialized") !== "1") {
      sessionStorage.setItem("test.clerk.initialized", "1");
      if (token) sessionStorage.setItem("test.clerk.token", token);
    }
    const session = () => current() ? { id: "sess_test", getToken: async () => current() } : null;
    w.Clerk = {
      session: session(),
      load: async () => { if (failure === "load") throw new Error("provider unavailable"); },
      addListener: (fn: typeof listener) => { listener = fn; },
      mountSignIn: (node: HTMLElement) => { node.textContent = "Clerk sign-in"; },
      get client() { return { signedInSessions: current() ? [{ id: "sess_test" }] : [] }; },
      // Like clerk-js: it reports the session gone, and only then asks its server to end it. A reload
      // in between cancels the request. A network error is swallowed, with the session still there.
      signOut: async (after?: () => unknown) => {
        w.Clerk.session = undefined;
        listener({ session: undefined });
        await new Promise((r) => setTimeout(r, 300));
        if (sessionStorage.getItem("test.clerk.offline") !== "1") sessionStorage.removeItem("test.clerk.token");
        w.Clerk.session = null;
        await after?.();
      },
    };
    w.testClerkSignIn = (value: string) => {
      sessionStorage.setItem("test.clerk.token", value);
      w.Clerk.session = session();
      listener({ session: w.Clerk.session });
    };
  }, { token, failure });
}

test("Clerk signup creates a handle, keeps its session fresh, and signs out", async ({ page, request }) => {
  const user = `user_${crypto.randomUUID()}`;
  const token = await sessionToken(request, user);
  await clerkBrowser(page, null);
  await page.goto("/console/");
  await expect(page.locator("#clerk-signin")).toHaveText("Clerk sign-in");
  await expect(page.locator("#clerkInviteNotice")).toContainText("by invitation");
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
  await expect(page.locator("#create")).toBeVisible();
  const handle = `clerk-${Date.now().toString(36)}`;
  await page.locator("#handleInput").fill(handle);
  await page.locator("#createBtn").click();
  await expect(page.locator("#who")).toHaveText(`@${handle}`);
  await expect(page.locator("#app")).toBeVisible();

  // A new JWT for this session is used on the next API call, without a page reload.
  const renewed = await sessionToken(request, user);
  await page.evaluate((t) => sessionStorage.setItem("test.clerk.token", t), renewed);
  expect(renewed).not.toBe(token);
  const billingRequest = page.waitForRequest((r) => new URL(r.url()).pathname === "/v1/payments");
  await page.locator('#tabs button[data-tab="billing"]').click();
  expect((await billingRequest).headers().authorization).toBe(`Bearer ${renewed}`);
  await expect(page.locator("#tallyNotice")).toContainText("devicebasedauth.org");
  await page.locator("#signout").click();
  await expect(page.locator("#signin")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
});

test("a sign-out that didn't reach Clerk says so", async ({ page, request }) => {
  await clerkBrowser(page, await sessionToken(request, `user_${crypto.randomUUID()}`));
  await page.goto("/console/");
  await expect(page.locator("#signout")).toBeVisible();
  await page.evaluate(() => sessionStorage.setItem("test.clerk.offline", "1"));
  const said = page.waitForEvent("dialog");
  void page.locator("#signout").click();
  const dialog = await said;
  expect(dialog.message()).toContain("still signed in");
  await dialog.accept();
});

test("an invalid Clerk session stops retrying and leaves DBA sign-in available", async ({ page }) => {
  await clerkBrowser(page, "eyJ.invalid.jwt");
  let accountRequests = 0;
  page.on("request", (r) => { if (new URL(r.url()).pathname === "/v1/account") accountRequests++; });
  await page.goto("/console/");
  await expect(page.locator("#authMsg")).toContainText("session was not accepted");
  await expect(page.locator("#dbaSignin")).toBeEnabled();
  await expect(page.locator("#signout")).toBeVisible();
  expect(accountRequests).toBe(1);
});

for (const failure of ["script", "load"] as const) {
  test(`DBA sign-in works when Clerk ${failure} fails`, async ({ page }) => {
    await clerkBrowser(page, null, failure);
    await page.goto("/console/");
    await expect(page.locator("#authMsg")).toContainText("Clerk sign-in is unavailable");
    await page.locator("#dbaSignin").click();
    await expect(page.locator("#create")).toBeVisible();
    await expect(page.locator("#app")).toBeVisible();
  });
}

test("a chosen API token takes precedence over an existing Clerk session", async ({ page, request }) => {
  const account = await bootstrap(request);
  await clerkBrowser(page, await sessionToken(request, `user_${crypto.randomUUID()}`));
  await page.goto("/console/");
  await expect(page.locator("#create")).toBeVisible();
  await page.evaluate((t) => localStorage.setItem("subetha.token", t), account.token);
  await page.reload();
  await expect(page.locator("#who")).toHaveText(`@${account.handle}`);
  expect((await request.get("/v1/account", { headers: auth(account.token) })).ok()).toBe(true);
});

test("a DBA customer links Clerk and returns to the same account through Clerk", async ({ page, request }) => {
  await clerkBrowser(page, null);
  await page.goto("/console/");
  await page.locator("#dbaSignin").click();
  await expect(page.locator("#create")).toBeVisible();
  const handle = `linked-${Date.now().toString(36)}`;
  await page.locator("#handleInput").fill(handle);
  await page.locator("#createBtn").click();
  await expect(page.locator("#who")).toHaveText(`@${handle}`);
  const dbaToken = await page.evaluate(() => localStorage.getItem("subetha.token"));
  const original = await (await request.get("/v1/account", { headers: auth(dbaToken!) })).json();
  await page.locator('#tabs button[data-tab="devices"]').click();
  await expect(page.locator("#clerkLinkBtn")).toHaveText("Sign in with Clerk to link");
  const token = await sessionToken(request, `user_${crypto.randomUUID()}`);
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
  await expect(page.locator("#clerkLinkBtn")).toHaveText("Link this Clerk sign-in");
  await page.locator("#clerkLinkBtn").click();
  await expect(page.locator("#clerkLinkStatus")).toHaveText("Clerk is linked to this account.");
  await page.locator("#signout").click();
  await expect(page.locator("#signin")).toBeVisible();
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
  await expect(page.locator("#who")).toHaveText(`@${handle}`);
  const clerkAccount = await (await request.get("/v1/account", { headers: auth(token) })).json();
  expect(clerkAccount.id).toBe(original.id);
  expect(clerkAccount.balance_usd_micros).toBe(original.balance_usd_micros);
  await page.locator('#tabs button[data-tab="devices"]').click();
  await expect(page.locator("#dbaStatus")).toContainText("Linked to devicebasedauth.org account");
});

test("DBA provider failures show an error and allow retrying", async ({ page }) => {
  await page.route("**/v1/dba/signin/start", (route) => route.abort());
  await page.goto("/console/");
  await page.locator("#dbaSignin").click();
  await expect(page.locator("#dbaSigninMsg")).not.toBeEmpty();
  await expect(page.locator("#dbaSignin")).toBeEnabled();
});
