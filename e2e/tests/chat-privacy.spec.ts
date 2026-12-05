// A channel's owner changes its privacy and end-to-end encryption in the app (docs/chat-privacy.md):
// the settings panel explains who can see and read the channel and links to the details; others see
// it read-only; the change is reviewed and confirmed first; members' open apps follow it live; and
// a member whose browser saw the channel encrypted is told, and must confirm, before their first
// message goes out in the clear after encryption was turned off.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { auth, bootstrap, type DevAccount } from "./helpers.ts";

async function chatAs(browser: Browser, who: DevAccount): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/chat/");
  await page.locator("#token").fill(who.token);
  await page.locator("#tokenSignin").click();
  await expect(page.locator(".sidebar")).toBeVisible();
  return page;
}

async function send(page: Page, text: string) {
  const editor = page.locator(".main .composer .cm-content");
  await editor.click();
  await editor.pressSequentially(text);
  await page.keyboard.press("Enter");
}

test("the owner turns encryption on and off; members follow live and confirm before posting in the clear", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Privacy Co" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code: invite.code, handle: "bob" } })).status()).toBe(201);
  expect((await request.post(`/v1/chat/${ws}/channels`, { headers: auth(alice.token), data: { name: "proj" } })).status()).toBe(201);
  expect((await request.post(`/v1/chat/${ws}/channels/proj/members`, { headers: auth(bob.token), data: {} })).status()).toBeLessThan(300);
  // A member made the channel? No: Alice did. Bob posts something while it's public and plain.
  expect((await request.post(`/v1/chat/${ws}/channels/proj/messages`, { headers: auth(bob.token), data: { message: "posted in the clear" } })).status()).toBe(200);

  // The docs the app links to are served beside it, with the sections it links to.
  const docs = await request.get("/docs/chat-privacy");
  expect(docs.status()).toBe(200);
  const html = await docs.text();
  for (const id of ["at-a-glance", "public-channels", "private-channels", "end-to-end-encrypted-channels", "turning-encryption-on", "turning-encryption-off", "making-a-channel-public", "making-a-channel-private", "what-the-relay-can-always-see", "ai-clients-and-bridges", "encrypted-direct-messages"]) {
    expect(html, id).toContain(`id="${id}"`);
  }

  // Bob (not its creator, not an admin) reads the settings but can't change them.
  const b = await chatAs(browser, bob);
  await b.goto(`/chat/@${ws}/proj`);
  await expect(b.locator(".main .live-dot.on")).toBeVisible();
  await b.locator("#roomSettingsBtn").click();
  await expect(b.locator("#seeNow")).toContainText(`Everyone in @${ws}`);
  await expect(b.locator("#readNow")).toContainText("the relay stores them in a form it can read");
  await expect(b.locator("#settingsReadOnly")).toContainText(`@${alice.handle}, who created it,`);
  await expect(b.locator("#privacyDocsLink")).toHaveAttribute("href", "/docs/chat-privacy#at-a-glance");
  await expect(b.locator("#encToggle")).toHaveCount(0);
  await b.locator('[aria-label="Close"]').click();

  // Alice turns encryption on, after reviewing what it does.
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/proj`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  await a.locator("#roomSettingsBtn").click();
  await a.locator("#encToggle").check();
  await expect(a.locator("#changeReview")).toContainText("The channel becomes private");
  await expect(a.locator("#changeReview")).toContainText("Earlier messages stay as they were");
  await expect(a.locator("#changeReview a.doc-link").first()).toHaveAttribute("href", /\/docs\/chat-privacy#/);
  await a.locator("#saveSettings").click();
  await expect(a.locator(".toast")).toContainText("is now private and end-to-end encrypted");
  await expect(a.locator("#readNow")).toContainText("encrypted on members' devices");
  await a.locator('[aria-label="Close"]').click();
  await expect(a.locator("#roomTitle")).toHaveText("🔐 proj");
  await expect(a.locator("#e2eeBadge")).toHaveAttribute("href", "/docs/chat-privacy#end-to-end-encrypted-channels");
  await expect(a.locator(".main .msg", { hasText: "turned on end-to-end encryption" })).toBeVisible();

  // Bob's open app follows: the announcement arrives, the room is encrypted.
  await expect(b.locator(".main .msg", { hasText: "turned on end-to-end encryption" })).toBeVisible();
  await expect(b.locator("#roomTitle")).toHaveText("🔐 proj");
  // Alice's app shares the new key with Bob's browser when it next opens the room.
  await a.goto(`/chat/@${ws}/general`);
  await a.goto(`/chat/@${ws}/proj`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  await send(a, "SECRET-4711 from now on");
  await expect(b.locator(".main .msg", { hasText: "SECRET-4711 from now on" })).toBeVisible({ timeout: 20_000 });
  const hist = (await (await request.get(`/v1/chat/${ws}/channels/proj/messages`, { headers: auth(alice.token) })).json()) as { messages: { message?: string; enc?: unknown; kind: string }[] };
  expect(hist.messages.some((m) => m.message === "posted in the clear" && m.enc === undefined)).toBe(true);
  expect(hist.messages.filter((m) => m.enc !== undefined).every((m) => !String(m.message).includes("SECRET-4711"))).toBe(true);

  // Alice turns it off: saving needs an explicit "I understand".
  await a.locator("#roomSettingsBtn").click();
  await a.locator("#encToggle").uncheck();
  await expect(a.locator("#changeReview")).toContainText("messages are sent in the clear");
  await expect(a.locator("#saveSettings")).toBeDisabled();
  await a.locator("#confirmRisk").check();
  await a.locator("#saveSettings").click();
  await expect(a.locator(".toast")).toContainText("is now private.");
  await expect(a.locator("#encryptionChanged")).toContainText(`turned off by @${alice.handle}`);
  await a.locator('[aria-label="Close"]').click();
  await expect(a.locator("#roomTitle")).toHaveText("🔒 proj");
  // She made the change herself: no notice for her.
  await expect(a.locator("#encryptionOff")).toHaveCount(0);

  // Bob's browser saw the room encrypted: it must confirm before the first message in the clear.
  await expect(b.locator("#encryptionOff")).toBeVisible();
  await expect(b.locator("#encryptionOff")).toContainText(`by @${alice.handle}`);
  await expect(b.locator(".main .composer")).toHaveCount(0);
  // The encrypted message from before is still readable here.
  await expect(b.locator(".main .msg", { hasText: "SECRET-4711 from now on" })).toBeVisible();
  // The notice stays after a reload, until confirmed.
  await b.reload();
  await expect(b.locator("#encryptionOff")).toBeVisible();
  await b.locator("#ackEncryptionOff").click();
  await expect(b.locator("#encryptionOff")).toHaveCount(0);
  await send(b, "now in the clear, knowingly");
  await expect(b.locator(".main .msg", { hasText: "now in the clear, knowingly" })).toBeVisible();
  const after = (await (await request.get(`/v1/chat/${ws}/channels/proj/messages`, { headers: auth(alice.token) })).json()) as { messages: { message?: string; enc?: unknown }[] };
  expect(after.messages.some((m) => m.message === "now in the clear, knowingly" && m.enc === undefined)).toBe(true);
});
