// Invite links (spec/chat.md §3.2): a member makes a link with credit in the app, and someone with
// no SubEtha account opens it on a phone, creates an account, keeps the token and lands in the
// workspace with the credit. The same link answers curl with instructions.
import { devices, expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { CHAT_SESSION, chatPage, signInToChat } from "./people.ts";

const SHOTS = process.env.E2E_SCREENSHOTS;

test("an invite link with credit takes someone new from a phone to the workspace", async ({ browser, request }) => {
  const alice = await bootstrap(request, 40);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Link Co" } })).status()).toBe(201);

  // Alice makes a link for 2 people with $5 each.
  const a = await chatPage(browser);
  await signInToChat(a, alice);
  await a.getByRole("link", { name: `@${ws}` }).first().click();
  await a.locator("#inviteBtn").click();
  await a.locator("#inviteUses").fill("2");
  await a.locator("#inviteCredit").fill("5");
  await expect(a.locator("#inviteCreditNote")).toContainText("$10.00 (2 × $5.00) comes out of your balance when you make the link");
  // That spends money, so the console makes it, where she signs in with her account.
  await a.context().addInitScript(([origin, t]) => { if (location.origin === origin) localStorage.setItem("subetha.token", t!); }, [BASE, alice.token]);
  const opened = a.waitForEvent("popup");
  await a.locator("#createInvite").click();
  const inConsole = await opened;
  await expect(inConsole.locator("#chatInviteText")).toContainText("Each gets $5.00, so $10.00 comes out of your balance now. The link works for 7 days.");
  await inConsole.locator("#chatInviteBtn").click();
  await expect(inConsole.locator("#chatInviteUrl")).toHaveValue(new RegExp(`/join/@${ws}/inv_[a-z2-7]+$`));
  const url = await inConsole.locator("#chatInviteUrl").inputValue();
  await inConsole.close();
  await a.bringToFront();
  await a.evaluate(() => dispatchEvent(new Event("focus")));
  await expect(a.locator(".invite-row.open")).toContainText("$5.00 each");
  // One without credit is made in chat.
  await a.locator("#inviteCredit").fill("0");
  await a.locator("#createInvite").click();
  await expect(a.locator("#inviteUrl")).toHaveValue(new RegExp(`/join/@${ws}/inv_`));
  await a.getByRole("button", { name: "QR code" }).click();
  await expect(a.locator(".qr svg")).toBeVisible();
  const made = a.locator(".invite-row.open", { hasNotText: "$5.00 each" });
  await made.getByRole("button", { name: "Revoke" }).click();
  await expect(made).toHaveCount(0);
  if (SHOTS) await a.screenshot({ path: `${SHOTS}/invite-panel.png` });

  // curl gets instructions, not a web page.
  const text = await request.get(url, { headers: { accept: "*/*" } });
  expect(await text.text()).toContain(`curl -X POST ${url} -d handle=YOUR-HANDLE`);

  // Ada opens it on her phone, with no account. Invite links are the relay's, so from here she uses
  // the chat it serves itself.
  const phone = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
  await phone.goto(url);
  await expect(phone.getByRole("heading", { name: "Join Link Co" })).toBeVisible();
  await expect(phone.locator("#inviteCredit")).toHaveText("🎁 Includes $5.00 of credit");
  await expect(phone.locator("#invite-static")).toHaveCount(0);
  if (SHOTS) await phone.screenshot({ path: `${SHOTS}/join-phone.png`, fullPage: true });
  const handle = `ada${Date.now().toString(36)}`;
  await phone.locator("#joinNewHandle").fill(handle);
  await phone.locator("#joinNewName").fill("Ada");
  await phone.locator("#joinNewBtn").click();
  await expect(phone.getByRole("heading", { name: `You're in @${ws}` })).toBeVisible();
  await expect(phone.locator("#newToken")).toHaveValue(/^se_/);
  const token = await phone.locator("#newToken").inputValue();
  await expect(phone.locator("#enterWorkspace")).toBeDisabled();
  if (SHOTS) await phone.screenshot({ path: `${SHOTS}/joined-phone.png`, fullPage: true });
  await phone.locator("#tokenSaved").check();
  await phone.locator("#enterWorkspace").click();
  await expect(phone).toHaveURL(new RegExp(`/chat/@${ws}/general$`));
  await expect(phone.locator("#roomTitle")).toHaveText("#general");

  // Her new account holds the credit; Alice sees the invite half used.
  const bal = (await (await request.get("/v1/balance", { headers: auth(token) })).json()) as { available_usd_micros: number };
  expect(bal.available_usd_micros).toBeGreaterThan(4_990_000);
  // Her phone keeps chat's own session, not the account's token.
  const kept = await phone.evaluate((k) => localStorage.getItem(k), CHAT_SESSION);
  expect(await phone.evaluate((t) => Object.values({ ...localStorage, ...sessionStorage }).some((v) => String(v).includes(t)), token)).toBe(false);
  expect((await request.get("/v1/balance", { headers: auth(kept!) })).status()).toBe(403);
  await a.locator("#inviteBtn").click();
  await a.locator("#inviteBtn").click();
  await expect(a.locator(".invite-row.open")).toContainText("1 of 2 used");

  // Someone already signed in to chat on its own origin joins there, as themselves.
  const bob = await bootstrap(request, 5);
  const b = await chatPage(browser);
  await signInToChat(b, bob);
  await b.goto(new URL(url).pathname);
  await expect(b.locator("#joinLinkHandle")).toHaveValue(bob.handle);
  if (SHOTS) await b.screenshot({ path: `${SHOTS}/join-desktop-signed-in.png` });
  await b.locator("#joinLinkBtn").click();
  await expect(b.getByRole("heading", { name: `You're in @${ws}` })).toBeVisible();
  await b.locator("#enterWorkspace").click();
  await expect(b).toHaveURL(new RegExp(`/chat/@${ws}/general$`));

  // Used up now: the link says so.
  const dead = await (await browser.newContext()).newPage();
  await dead.goto(url);
  await expect(dead.locator("#inviteDead")).toContainText("used up");
});

/** Alice has just signed in to the chat app, which has one new workspace. */
async function aliceSignsIn(browser: Browser, request: APIRequestContext): Promise<{ a: Page; ws: string }> {
  const alice = await bootstrap(request, 5);
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: {} })).status()).toBe(201);
  const a = await chatPage(browser);
  await signInToChat(a, alice);
  return { a, ws: alice.handle };
}

test("a panel opened while the workspace loads stays open when it lands in #general", async ({ browser, request }) => {
  const { a, ws } = await aliceSignsIn(browser, request);
  // The sidebar shows before the unread counts arrive; the app goes to #general after them.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await a.route("**/me/unreads", async (route) => { await held; await route.continue(); });
  await a.getByRole("link", { name: `@${ws}` }).first().click();
  await a.locator("#inviteBtn").click();
  await expect(a.locator("#createInvite")).toBeVisible();
  release();
  await expect(a).toHaveURL(new RegExp(`/chat/@${ws}/general$`));
  await a.locator("#createInvite").click();
  await expect(a.locator("#inviteUrl")).toHaveValue(new RegExp(`/join/@${ws}/inv_`));
});

test("a panel opened while a room's address loads stays open when the room opens", async ({ browser, request }) => {
  const { a, ws } = await aliceSignsIn(browser, request);
  await expect(a.getByRole("button", { name: "Sign out" })).toBeVisible();
  // Opening a room's address shows the sidebar before the unread counts arrive, and the room after them.
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  await a.route("**/me/unreads", async (route) => { await held; await route.continue(); });
  await a.goto(`/chat/@${ws}/general`);
  await a.locator("#inviteBtn").click();
  await expect(a.locator("#createInvite")).toBeVisible();
  // The room loads its history after the step that used to close the panel.
  const history = a.waitForResponse((r) => /\/channels\/general\/messages(\?|$)/.test(new URL(r.url()).pathname + new URL(r.url()).search));
  release();
  await history;
  await expect(a.locator("#createInvite")).toBeVisible();
  await a.locator("#createInvite").click();
  await expect(a.locator("#inviteUrl")).toHaveValue(new RegExp(`/join/@${ws}/inv_`));
});
