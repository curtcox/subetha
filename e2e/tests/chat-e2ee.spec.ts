// SubEtha Chat Phase 9 (CHAT_PLAN.md C3): an end-to-end encrypted channel in the app. Each browser
// is a chat device; the creator's makes the room key, members' clients seal it to each other's
// devices, and the relay only ever holds ciphertext and sealed keys.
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

test("an encrypted channel: messages are readable in members' browsers, not on the relay", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Vault Co" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code: invite.code, handle: "bob" } })).status()).toBe(201);

  // Alice creates #vault, end-to-end encrypted, in the app.
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/general`);
  await a.getByRole("button", { name: "Create a channel" }).click();
  await a.getByLabel("Channel name").fill("vault");
  await a.locator("#newChannelEncrypted").check();
  await a.getByRole("button", { name: "Create", exact: true }).click();
  await expect(a).toHaveURL(new RegExp(`/chat/@${ws}/vault$`));
  await expect(a.locator("#roomTitle")).toHaveText("🔐 vault");
  await expect(a.locator("#e2eeBadge")).toBeVisible();
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  // Attachments are encrypted on the device; integrations still cannot read this room.
  const files = a.locator(".main [data-testid=composer-files]");
  await expect(files).toHaveCount(1);
  await expect(a.locator("#roomIntegrationsBtn")).toHaveCount(0);
  const attachmentText = "PRIVATE-ATTACHMENT-4711: only member devices may read this";
  const upload = a.waitForResponse(r => r.url().includes(`/v1/chat/${ws}/uploads`) && r.request().method() === "POST");
  await files.setInputFiles({ name: "private-notes.txt", mimeType: "text/plain", buffer: Buffer.from(attachmentText) });
  const uploadResponse = await upload;
  expect(uploadResponse.status()).toBe(201);
  const stored = await uploadResponse.json() as { url: string; name: string };
  expect(stored.name).toBe("encrypted.bin");
  const relayBytes = await request.get(stored.url);
  expect(relayBytes.ok()).toBe(true);
  const ciphertext = await relayBytes.body();
  expect(ciphertext.length).toBeGreaterThan(Buffer.byteLength(attachmentText));
  expect(ciphertext.includes(Buffer.from(attachmentText))).toBe(false);
  await expect(a.locator(".main .pending.ready", { hasText: "private-notes.txt" })).toBeVisible();
  await send(a, "the code is **4711** https://example.com/vault");
  await expect(a.locator(".main .msg", { hasText: "the code is 4711" }).locator("strong")).toHaveText("4711");
  // Commands would be read by the relay.
  await send(a, "/remind me in 1h about it");
  await expect(a.locator(".toast")).toContainText("Commands are off in encrypted rooms");

  // The relay has only ciphertext.
  const hist = (await (await request.get(`/v1/chat/${ws}/channels/vault/messages`, { headers: auth(alice.token) })).json()) as { messages: { message?: string; enc?: unknown }[] };
  expect(hist.messages).toHaveLength(1);
  expect(hist.messages[0]!.enc).toBeTruthy();
  expect(hist.messages[0]!.message).not.toContain("4711");
  expect(JSON.stringify(hist)).not.toContain("private-notes.txt");
  expect(JSON.stringify(hist)).not.toContain(attachmentText);

  // Bob is added; his browser has no key yet and says so.
  expect((await request.post(`/v1/chat/${ws}/channels/vault/members`, { headers: auth(alice.token), data: { handle: "bob" } })).status()).toBe(201);
  const b = await chatAs(browser, bob);
  await b.goto(`/chat/@${ws}/vault`);
  await expect(b.locator("#keyWaiting")).toBeVisible();
  await expect(b.locator(".main .msg").first()).toContainText("this device wasn't given its key");

  // Alice's app shares the key with Bob's browser the next time it opens the room; Bob's app picks it up.
  await a.goto(`/chat/@${ws}/general`);
  await a.goto(`/chat/@${ws}/vault`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  await expect(b.locator(".main .msg", { hasText: "the code is 4711" })).toBeVisible({ timeout: 15_000 });
  await expect(b.locator("#keyWaiting")).toHaveCount(0);
  // Bob decrypts and verifies the attachment locally; the relay still serves only ciphertext.
  const openedAttachment = b.locator('.main a[download="private-notes.txt"]').first();
  await expect(openedAttachment).toHaveAttribute("href", /^blob:/);
  expect(await openedAttachment.evaluate(async (link: HTMLAnchorElement) => (await fetch(link.href)).text())).toBe(attachmentText);
  // No link preview for an encrypted message.
  await expect(b.locator(".main .preview")).toHaveCount(0);

  // Bob answers; Alice reads it live.
  await expect(b.locator(".main .live-dot.on")).toBeVisible();
  await send(b, "got it, thanks @" + alice.handle);
  await expect(a.locator(".main .msg", { hasText: "got it, thanks" })).toBeVisible();
  // Search never finds it.
  const s = (await (await request.get(`/v1/chat/${ws}/search?q=4711`, { headers: auth(alice.token) })).json()) as { results: unknown[] };
  expect(s.results).toEqual([]);
});

test("one person's second browser gets the keys from the first, and nothing after it is removed", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5), ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Diary" } })).status()).toBe(201);
  expect((await request.post(`/v1/chat/${ws}/channels`, { headers: auth(alice.token), data: { name: "diary", encrypted: true } })).status()).toBe(201);
  const room = `/chat/@${ws}/diary`, said = (page: Page, text: string) => page.locator(".main .msg", { hasText: text });

  const laptop = await chatAs(browser, alice);
  await laptop.goto(room);
  await expect(laptop.locator(".main .live-dot.on")).toBeVisible();
  await send(laptop, "written on the laptop");
  await expect(said(laptop, "written on the laptop")).toBeVisible();

  // The same account in a second browser: it says why it can't read yet, until the first shares the key.
  await laptop.goto(`/chat/@${ws}/general`);
  const phone = await chatAs(browser, alice);
  await phone.goto(room);
  await expect(phone.locator("#keyWaiting")).toContainText("another of yours");
  await expect(phone.locator(".main .msg").first()).toContainText("this device wasn't given its key");
  await laptop.goto(room);
  await expect(said(phone, "written on the laptop")).toBeVisible({ timeout: 15_000 });

  // Removed from the laptop, it keeps what it read and can't read what comes next.
  await laptop.locator("#roomSettingsBtn").click();
  laptop.once("dialog", (d) => void d.accept());
  await laptop.locator("[data-remove-device]").click();
  await expect(laptop.locator("[data-remove-device]")).toHaveCount(0);
  await laptop.goto(room);
  await expect(laptop.locator(".main .live-dot.on")).toBeVisible();
  await send(laptop, "written after it was lost");
  await expect(said(laptop, "written after it was lost")).toBeVisible();
  await expect(phone.locator(".main .msg .body")).toHaveText(["written on the laptop", "Encrypted message: this device wasn't given its key."]);
});
