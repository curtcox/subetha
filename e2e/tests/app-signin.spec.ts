// Signing in to chat through the console, and out again, where the relay serves chat and where chat has an
// origin of its own (CHAT_ORIGIN_PLAN.md §3). Chat gets a limited session and never the sign-in itself.
import { expect, test, type Page } from "@playwright/test";
import { clerkBrowser } from "./clerk-browser.ts";
import { auth, BASE, bootstrap, CHAT } from "./helpers.ts";
import { CHAT_SESSION, createNewAccount, pickHandle, signInWithClerk, signInWithDba, unique } from "./people.ts";

const sessionOf = (page: Page) => page.evaluate((k) => localStorage.getItem(k), CHAT_SESSION);
const signOutButton = (page: Page) => page.getByRole("button", { name: "Sign out" });

for (const [where, origin] of [["on the relay", BASE], ["on its own origin", CHAT]] as const) {
  for (const way of ["devicebasedauth.org", "Google or GitHub", "an API token"] as const) {
    test(`chat ${where}, with ${way}: sign in and come back, and signing out at either end ends both`, async ({ browser, request }) => {
      // No ownAddress(): a header of the browser's own would fail chat's cross-origin calls, which this tests.
      const context = await browser.newContext();
      const page = await context.newPage(), handle = unique("ada"), user = `user_${unique("ada")}`;
      const pasted = way === "an API token" ? (await bootstrap(request)).token : null;
      if (way === "devicebasedauth.org") await context.addCookies([{ name: "e2e_dba", value: `acct_${unique("ada")}`, domain: "localhost", path: "/" }]);
      if (way === "Google or GitHub") await clerkBrowser(page, null);
      const atConsole = async () => {
        await page.locator("#consoleSignin").click();
        await expect(page.locator("#appRequest")).toHaveText("Sign in to continue to SubEtha Chat.");
        await expect(page).toHaveURL(`${BASE}/console/`);
        if (way === "devicebasedauth.org") await signInWithDba(page);
        else if (way === "Google or GitHub") await signInWithClerk(page, request, user);
        else {
          await page.locator("#moreSignins summary").click();
          await page.locator("#tokenInput").fill(pasted!);
          await page.locator("#tokenBtn").click();
        }
      };
      const inChat = async (path: string) => {
        // Chat's own asset server writes "@" as "%40" in a deep link.
        await expect.poll(() => decodeURIComponent(page.url())).toBe(origin + path);
        await expect(signOutButton(page)).toBeVisible();
        return (await sessionOf(page))!;
      };
      const works = async (token: string) => (await request.get("/v1/app-sessions", { headers: auth(token) })).status();

      // Someone new says so first, and is back on the page they came from.
      await page.goto(`${origin}/chat/@nobody/general`);
      await atConsole();
      if (way === "Google or GitHub") {
        await createNewAccount(page);
        await page.locator("#handleInput").fill(handle);
        await page.locator("#createBtn").click();
      } else if (way === "devicebasedauth.org") await page.locator("#choiceNew").click();
      const first = await inChat("/chat/@nobody/general");
      expect(await works(first)).toBe(200);
      expect((await request.get("/v1/account", { headers: auth(first) })).status()).toBe(403);
      if (origin === CHAT) expect(await page.evaluate(() => localStorage.getItem("subetha.token"))).toBeNull();
      await page.reload();
      await expect(signOutButton(page)).toBeVisible();

      // Signing out of chat signs out of the console too.
      await signOutButton(page).click();
      await expect(page).toHaveURL(`${origin}/chat/`);
      await expect(page.locator("#consoleSignin")).toBeVisible();
      expect(await works(first)).toBe(401);
      await page.goto(`${BASE}/console/`);
      await expect(page.locator("#signin")).toBeVisible();

      // And the reverse.
      await page.goto(`${origin}/chat/`);
      await atConsole();
      const second = await inChat("/chat/");
      await page.goto(`${BASE}/console/`);
      if (way === "devicebasedauth.org") await pickHandle(page, handle);
      await page.locator("#signout").click();
      await expect(page.locator("#signin")).toBeVisible();
      expect(await works(second)).toBe(401);
      await page.goto(`${origin}/chat/`);
      await expect(page.locator("#consoleSignin")).toBeVisible();
      if (pasted) expect((await request.get("/v1/account", { headers: auth(pasted) })).status()).toBe(200);
      await context.close();
    });
  }
}

test("already signed in to the console, chat's sign-in needs nothing more", async ({ page, request }) => {
  const alice = await bootstrap(request);
  await page.goto("/console/");
  await page.evaluate((t) => localStorage.setItem("subetha.token", t), alice.token);
  await page.goto("/chat/");
  await page.locator("#consoleSignin").click();
  await expect(signOutButton(page)).toBeVisible();
  await expect(page).toHaveURL(`${BASE}/chat/`);
});

test("links can't sign anyone in as someone else, send a code elsewhere, or sign them out", async ({ page, request }) => {
  const alice = await bootstrap(request);
  await page.goto(`${CHAT}/chat/#session=1&code=someone-elses&state=made-up`);
  await expect(page.getByText("That sign-in didn't start in this tab")).toBeVisible();
  await expect(page).toHaveURL(`${CHAT}/chat/`);
  expect(await sessionOf(page)).toBeNull();

  await page.goto("/console/");
  await page.evaluate((t) => localStorage.setItem("subetha.token", t), alice.token);
  for (const app of ["elsewhere", "https://evil.example/"]) {
    await page.goto("about:blank");
    await page.goto(`/console/#${new URLSearchParams({ app, state: "s", challenge: "c".repeat(43) })}`);
    await expect(page.locator("#appRequest")).toContainText("this relay doesn't know it");
    await expect(page.locator("#who")).toHaveText(`@${alice.handle}`);
  }
  await page.goto("about:blank");
  await page.goto("/console/#signout=aaaaaaaaaaaaaaaa&app=chat");
  await expect(page).toHaveURL(`${BASE}/chat/`);
  await page.goto("/console/");
  await expect(page.locator("#who")).toHaveText(`@${alice.handle}`);
});
