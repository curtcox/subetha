// People with several devices. Each device is its own browser context, so nothing is shared between
// them but the accounts they sign in to.
import { expect, type APIRequestContext, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { clerkBrowser, clerkToken } from "./clerk-browser.ts";
import { auth, BASE } from "./helpers.ts";

const DBA = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 3}`;
export const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

interface Who {
  /** The DBA account this device is in: "acct_…", or "google:NAME" / "github:NAME" (mock-dba.mjs). */
  dba?: string;
  /** The person's user id at the console's own Google and GitHub sign-in. */
  clerk?: string;
}

/** A new device of someone's, at the console's sign-in page. */
export async function device(browser: Browser, request: APIRequestContext, who: Who, options: BrowserContextOptions = {}): Promise<Page> {
  // Signing in is limited by address, so each device has its own.
  const ip = `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  const context = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: { "cf-connecting-ip": ip }, ...options });
  if (who.dba) await context.addCookies([{ name: "e2e_dba", value: encodeURIComponent(who.dba), url: DBA }]);
  const page = await context.newPage();
  if (who.clerk) await clerkBrowser(page, null);
  await page.goto("/console/");
  await expect(page.locator("#dbaSignin")).toBeVisible();
  return page;
}

export const signInWithDba = (page: Page) => page.locator("#dbaSignin").click();
/** The console's own Google or GitHub button. */
export async function signInWithClerk(page: Page, request: APIRequestContext, user: string): Promise<void> {
  const token = await clerkToken(request, user);
  await page.waitForFunction(() => typeof (window as any).testClerkSignIn === "function");
  await page.evaluate((t) => (window as any).testClerkSignIn(t), token);
}

/** Answers "Do you already have an account?" with "Create a new one". */
export async function createNewAccount(page: Page): Promise<void> {
  await expect(page.locator("#choice")).toBeVisible();
  await expect(page.locator("#create")).toBeHidden();
  await page.locator("#choiceNew").click();
  await expect(page.locator("#create")).toBeVisible();
}
export async function pickHandle(page: Page, handle: string): Promise<void> {
  await page.locator("#handleInput").fill(handle);
  await page.locator("#createBtn").click();
  await expect(page.locator("#who")).toHaveText(`@${handle}`);
}

/** Links a Google or GitHub sign-in to a DBA account, as its Account page does. */
export async function linkAtDba(request: APIRequestContext, identity: string, account: string): Promise<void> {
  expect((await request.post(`${DBA}/test/identity`, { data: { identity, account } })).ok()).toBe(true);
}

/** The account a device's console session opens. */
export async function accountOf(page: Page, request: APIRequestContext): Promise<{ id: string; handle: string; balance_usd_micros: number }> {
  const token = await page.evaluate(() => localStorage.getItem("subetha.token") ?? sessionStorage.getItem("test.clerk.token"));
  const r = await request.get("/v1/account", { headers: auth(token!) });
  expect(r.ok()).toBe(true);
  return (await r.json()) as { id: string; handle: string; balance_usd_micros: number };
}
