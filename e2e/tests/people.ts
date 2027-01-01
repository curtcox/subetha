// People with several devices. Each device is its own browser context, so nothing is shared between
// them but the accounts they sign in to.
import { expect, type APIRequestContext, type Browser, type BrowserContextOptions, type Page } from "@playwright/test";
import { appSigninKeys } from "@subetha/sdk";
import { clerkBrowser, clerkToken } from "./clerk-browser.ts";
import { auth, BASE, bootstrap, CHAT, type DevAccount, ownAddress } from "./helpers.ts";

const DBA = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 3}`;
export const unique = (prefix: string) => `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

interface Who {
  /** The DBA account this device is in: "acct_…", or "google:NAME" / "github:NAME" (mock-dba.mjs). */
  dba?: string;
  /** The person's user id at the console's own Google and GitHub sign-in. */
  clerk?: string;
}

/** A new device of someone's, at the console's sign-in page. */
export async function device(browser: Browser, who: Who, options: BrowserContextOptions = {}): Promise<Page> {
  const context = await browser.newContext({ baseURL: BASE, extraHTTPHeaders: ownAddress(), ...options });
  if (who.dba) await context.addCookies([{ name: "e2e_dba", value: encodeURIComponent(who.dba), url: DBA }]);
  const page = await context.newPage();
  if (who.clerk) await clerkBrowser(page, null);
  await page.goto("/console/");
  await expect(page.locator("#dbaSignin")).toBeVisible();
  return page;
}

export const signInWithDba = (page: Page) => page.locator("#dbaSignin").click();
/** The console's own Google or GitHub button. */
export async function signInWithClerk(page: Page, request: APIRequestContext, user: string, claims?: Record<string, unknown>): Promise<void> {
  const token = await clerkToken(request, user, claims);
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

/** Gives an account money in tally, where a local relay calls it `local_<id>` (payerOf). */
export async function fund(request: APIRequestContext, account: string, usd: number): Promise<void> {
  const tally = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 5}`, micros = usd * 1e6;
  for (const [path, data] of [["/v1/dev/topups", { credit_microdollars: micros }], ["/v1/allowances/subetha", { amount_microdollars: micros }]] as const) {
    const headers = { authorization: `LocalDev local_${account}`, "idempotency-key": `e2e-${path}-${account}` };
    const r = await request.fetch(`${tally}${path}`, { method: path.includes("allowances") ? "PUT" : "POST", headers, data });
    expect(r.ok(), await r.text()).toBe(true);
  }
}

/** A page in a browser of its own whose paths are the chat app's, on chat's own origin. */
export async function chatPage(browser: Browser, options: BrowserContextOptions = {}): Promise<Page> {
  const page = await (await browser.newContext({ baseURL: CHAT, ...options })).newPage();
  page.on("console", (m) => { if (m.text().includes("Content Security Policy")) throw new Error(`chat's page policy stopped it: ${m.text()}`); });
  return page;
}

/** Where chat keeps its session (apps/chat/src/store/state.ts). */
export const CHAT_SESSION = "subetha.chat.session";
/** A session of the chat app's for an account, as the console gives it. */
export async function chatSession(request: APIRequestContext, token: string, app = "chat-site"): Promise<string> {
  const { verifier, challenge } = await appSigninKeys();
  const made = await request.post(`${BASE}/v1/app-sessions/code`, { headers: auth(token), data: { app, challenge } });
  expect(made.status(), await made.text()).toBe(200);
  const r = await request.post(`${BASE}/v1/app-sessions`, { headers: ownAddress(), data: { code: ((await made.json()) as { code: string }).code, verifier } });
  expect(r.status()).toBe(201);
  return ((await r.json()) as { token: string }).token;
}

/** Signs in to the chat app, without waiting for what it shows then. Going through the console is app-signin.spec.ts's. */
export async function signInToChat(page: Page, who: DevAccount): Promise<void> {
  const session = await chatSession(page.request, who.token);
  await page.goto(`${CHAT}/chat/`);
  await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [CHAT_SESSION, session]);
  await page.reload();
}

/** Alice's new workspace, `ws`, and Bob in it, who joined by invite (as `handle`, or their account's own handle). */
export async function workspaceWithBob(request: APIRequestContext, handle?: string): Promise<{ alice: DevAccount; bob: DevAccount; ws: string }> {
  const alice = await bootstrap(request, 5), bob = await bootstrap(request, 5), ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: {} })).status()).toBe(201);
  const { code } = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code, handle } })).status()).toBe(201);
  return { alice, bob, ws };
}

/** Someone signed in to the chat app with their token, in a browser context of their own. */
export async function chatAs(browser: Browser, who: DevAccount, options: BrowserContextOptions = {}): Promise<Page> {
  const page = await chatPage(browser, options);
  await signInToChat(page, who);
  await expect(page.locator(".sidebar")).toBeVisible();
  return page;
}

/** Types into a pane's composer (CodeMirror) the way a person does. */
export async function type(page: Page, pane: ".main" | ".thread", text: string) {
  const editor = page.locator(`${pane} .composer .cm-content`);
  await editor.click();
  await editor.pressSequentially(text);
}

/** Types a message into the main pane and sends it. */
export async function send(page: Page, text: string) {
  await type(page, ".main", text);
  await page.keyboard.press("Enter");
}
