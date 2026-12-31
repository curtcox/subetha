import { expect, test } from "@playwright/test";
import { clerkBrowser, clerkToken as sessionToken } from "./clerk-browser.ts";
import { createNewAccount } from "./people.ts";
import { auth, bootstrap } from "./helpers.ts";

test("Clerk signup creates a handle, keeps its session fresh, and signs out", async ({ page, request }) => {
  const user = `user_${crypto.randomUUID()}`;
  const token = await sessionToken(request, user);
  await clerkBrowser(page, null);
  await page.goto("/console/");
  await expect(page.locator("#clerk-signin")).toHaveText("Clerk sign-in");
  await expect(page.locator("#clerkInviteNotice")).toContainText("by invitation");
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
  await createNewAccount(page);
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

test("an ended saved token says how to sign in again, with nothing to sign out of", async ({ page }) => {
  await page.goto("/console/");
  await page.evaluate(() => localStorage.setItem("subetha.token", "se_ended0000000000_0000000000000000000000000000"));
  await page.reload();
  await expect(page.locator("#authMsg")).toContainText("has ended. Sign in again");
  await expect(page.locator("#signout")).toBeHidden();
  await expect(page.locator("#clerk-signin")).toBeAttached();
  await expect(page.locator("#moreSignins")).toHaveAttribute("open", "");
});

for (const failure of ["script", "load"] as const) {
  test(`DBA sign-in works when Clerk ${failure} fails`, async ({ page }) => {
    await clerkBrowser(page, null, failure);
    await page.goto("/console/");
    await expect(page.locator("#authMsg")).toContainText("Clerk sign-in is unavailable");
    await page.locator("#dbaSignin").click();
    await createNewAccount(page);
    await expect(page.locator("#app")).toBeVisible();
  });
}

test("a chosen API token takes precedence over an existing Clerk session", async ({ page, request }) => {
  const account = await bootstrap(request);
  await clerkBrowser(page, await sessionToken(request, `user_${crypto.randomUUID()}`));
  await page.goto("/console/");
  await expect(page.locator("#choice")).toBeVisible();
  await page.evaluate((t) => localStorage.setItem("subetha.token", t), account.token);
  await page.reload();
  await expect(page.locator("#who")).toHaveText(`@${account.handle}`);
  expect((await request.get("/v1/account", { headers: auth(account.token) })).ok()).toBe(true);
});

test("a DBA customer links Clerk and returns to the same account through Clerk", async ({ page, request }) => {
  await clerkBrowser(page, null);
  await page.goto("/console/");
  await page.locator("#dbaSignin").click();
  await createNewAccount(page);
  const handle = `linked-${Date.now().toString(36)}`;
  await page.locator("#handleInput").fill(handle);
  await page.locator("#createBtn").click();
  await expect(page.locator("#who")).toHaveText(`@${handle}`);
  const dbaToken = await page.evaluate(() => localStorage.getItem("subetha.token"));
  const original = await (await request.get("/v1/account", { headers: auth(dbaToken!) })).json();
  await page.locator('#tabs button[data-tab="devices"]').click();
  await expect(page.locator("#clerkLinkBtn")).toHaveText("Add a Google or GitHub sign-in");
  const token = await sessionToken(request, `user_${crypto.randomUUID()}`);
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
  await expect(page.locator("#clerkLinkBtn")).toHaveText("Add this sign-in");
  await page.locator("#clerkLinkBtn").click();
  await expect(page.locator("#clerkLinkStatus")).toHaveText("The sign-in this browser is using is added.");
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
