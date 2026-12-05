// SubEtha Chat Phase 9 accessibility audit: axe-core (WCAG 2.1 A and AA) over the app's screens —
// sign-in, a room with messages, a thread, search, the emoji picker, the new-channel dialog,
// notification settings, the policy and integrations panels — plus the keyboard: every message
// action is reachable without a mouse, and new messages are announced to screen readers.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { auth, bootstrap, type DevAccount } from "./helpers.ts";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"];

/** Violations on the page as it is, in the light and the dark scheme. */
async function audit(page: Page, screen: string) {
  const found: string[] = [];
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(100);
    const r = await new AxeBuilder({ page }).withTags(TAGS).analyze();
    found.push(...r.violations.map((v) => `${screen} (${colorScheme}): ${v.id} (${v.impact}) — ${v.help}\n    ${v.nodes.slice(0, 4).map((n) => `${n.target.join(" ")}: ${n.any[0]?.message ?? ""}`).join("\n    ")}`));
  }
  await page.emulateMedia({ colorScheme: "light" });
  return found;
}

async function chatAs(browser: Browser, who: DevAccount, o: { reducedMotion?: "reduce" } = {}): Promise<Page> {
  const page = await (await browser.newContext({ reducedMotion: o.reducedMotion ?? "no-preference" })).newPage();
  await page.goto("/chat/");
  await page.locator("#token").fill(who.token);
  await page.locator("#tokenSignin").click();
  await expect(page.locator(".sidebar")).toBeVisible();
  return page;
}

test("the app's screens pass axe (WCAG 2.1 AA)", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "A11y Co" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code: invite.code, handle: "bob" } })).status()).toBe(201);
  const root = (await (await request.post(`/v1/chat/${ws}/channels/general/messages`, { headers: auth(bob.token), data: { message: `hi @${ws}, **launch** is _Friday_ — see \`deploy.sh\` and https://example.com` } })).json()) as { id: string };
  await request.post(`/v1/chat/${ws}/channels/general/messages`, { headers: auth(alice.token), data: { message: "on it", thread: root.id } });
  await request.put(`/v1/chat/${ws}/channels/general/messages/${root.id}/reactions/%F0%9F%91%8D`, { headers: auth(alice.token) });

  const found: string[] = [];
  const signIn = await (await browser.newContext()).newPage();
  await signIn.goto("/chat/");
  await expect(signIn.locator("#token")).toBeVisible();
  found.push(...(await audit(signIn, "sign-in")));

  const a = await chatAs(browser, alice);
  found.push(...(await audit(a, "workspaces")));
  await a.goto(`/chat/@${ws}/general`);
  await expect(a.locator(".main .msg", { hasText: "launch" })).toBeVisible();
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  found.push(...(await audit(a, "room")));

  await a.locator(".main .msg", { hasText: "launch" }).hover();
  await a.getByRole("button", { name: "Reply in thread" }).first().click();
  await expect(a.locator(".thread .msg", { hasText: "on it" })).toBeVisible();
  found.push(...(await audit(a, "thread")));
  await a.getByRole("button", { name: "Close thread" }).click();

  await a.getByRole("button", { name: "Insert emoji" }).first().click();
  await expect(a.getByRole("dialog")).toBeVisible();
  found.push(...(await audit(a, "emoji picker")));
  await a.keyboard.press("Escape");

  await expect(async () => {
    await a.locator("#searchBox").fill("launch");
    await a.locator("#searchBox").press("Enter");
    await expect(a.locator("#searchResults .search-result")).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  found.push(...(await audit(a, "search")));
  await a.goto(`/chat/@${ws}/general`);

  await a.getByRole("button", { name: "Create a channel" }).click();
  found.push(...(await audit(a, "new channel")));
  await a.keyboard.press("Escape");
  await a.goto(`/chat/@${ws}/general`);

  await a.locator("#notificationsBtn").click();
  found.push(...(await audit(a, "notifications")));
  await a.goto(`/chat/@${ws}/general`);
  await a.locator("#roomPolicyBtn").click();
  found.push(...(await audit(a, "policy")));
  await a.goto(`/chat/@${ws}/general`);
  await a.locator("#roomIntegrationsBtn").click();
  found.push(...(await audit(a, "integrations")));
  await a.goto(`/chat/@${ws}/general`);
  // A private channel: alone in it, then the members panel with people to add.
  expect((await request.post(`/v1/chat/${ws}/channels`, { headers: auth(alice.token), data: { name: "hush", private: true } })).status()).toBe(201);
  await a.goto(`/chat/@${ws}/hush`);
  await expect(a.locator("#aloneInChannel")).toBeVisible();
  found.push(...(await audit(a, "private channel, alone")));
  await a.locator("#roomMembersBtn").click();
  await a.getByRole("checkbox", { name: /@bob/ }).check();
  found.push(...(await audit(a, "channel members")));
  // Its privacy and encryption settings, with a change under review (and the confirmation it needs).
  await a.locator('[aria-label="Close"]').click();
  await a.locator("#roomSettingsBtn").click();
  await a.locator("#visPublic").check();
  await expect(a.locator("#changeReview")).toBeVisible();
  found.push(...(await audit(a, "channel settings")));
  await a.goto(`/chat/@${ws}/general`);
  await a.locator("#inviteBtn").click();
  await a.locator("#inviteUses").fill("2");
  await a.locator("#inviteCredit").fill("1");
  await a.locator("#createInvite").click();
  const link = await a.locator("#inviteUrl").inputValue();
  await a.getByRole("button", { name: "QR code" }).click();
  found.push(...(await audit(a, "invite")));
  // The page an invite link opens, signed out (new or existing account) and signed in.
  const guest = await (await browser.newContext()).newPage();
  await guest.goto(link);
  await expect(guest.locator("#joinNewHandle")).toBeVisible();
  found.push(...(await audit(guest, "join (new)")));
  await guest.locator("#joinExistingTab").click();
  found.push(...(await audit(guest, "join (existing)")));
  const carol = await chatAs(browser, await bootstrap(request, 1));
  await carol.goto(link);
  await expect(carol.locator("#joinLinkBtn")).toBeVisible();
  found.push(...(await audit(carol, "join (signed in)")));
  await a.goto(link);
  await expect(a.getByRole("button", { name: `Open @${ws}` })).toBeVisible();
  found.push(...(await audit(a, "join (already a member)")));

  expect(found, found.join("\n")).toEqual([]);
});

test("messages can be read and acted on from the keyboard, and new ones are announced", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: {} })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code: invite.code, handle: "bob" } })).status()).toBe(201);
  for (const text of ["first", "second", "third"]) await request.post(`/v1/chat/${ws}/channels/general/messages`, { headers: auth(bob.token), data: { message: text } });

  const a = await chatAs(browser, alice, { reducedMotion: "reduce" });
  await a.goto(`/chat/@${ws}/general`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();

  // A skip link, first on the page and shown when focused, leads past the sidebar.
  const skip = a.getByRole("link", { name: "Skip to the conversation" });
  expect(await a.evaluate(() => document.querySelector("a[href], button, input")?.textContent)).toBe("Skip to the conversation");
  await skip.focus();
  await expect(skip).toBeFocused();
  await expect.poll(async () => (await skip.boundingBox())!.y).toBeGreaterThanOrEqual(0);
  await a.keyboard.press("Enter");
  await expect(a.locator("main#main")).toBeFocused();

  // The list is one Tab stop: the newest message. Arrows move between messages.
  const log = a.getByRole("log", { name: "Messages" });
  await expect(log).toHaveAttribute("aria-live", "polite");
  const msg = (text: string) => log.locator("article.msg", { hasText: text });
  await msg("third").focus();
  await expect(log.locator("article.msg[tabindex='0']")).toHaveCount(1);
  await a.keyboard.press("ArrowUp");
  await expect(msg("second")).toBeFocused();
  await a.keyboard.press("Home");
  await expect(msg("first")).toBeFocused();
  await a.keyboard.press("ArrowDown");
  await expect(msg("second")).toBeFocused();
  // Its actions show and are reachable with Tab; a reaction can be added without a mouse.
  await expect(msg("second").getByRole("toolbar", { name: "Message actions" })).toBeVisible();
  await a.keyboard.press("Tab");
  const firstAction = msg("second").getByRole("toolbar").getByRole("button").first();
  await expect(firstAction).toBeFocused();
  await a.keyboard.press("Enter");
  await expect(msg("second").locator(".reactions button[aria-pressed=true]")).toHaveCount(1);
  // Escape goes back to the composer; Tab back into the list lands on the message you were on.
  await msg("second").focus();
  await a.keyboard.press("Escape");
  await expect(a.locator(".main .composer .cm-content")).toBeFocused();
  await expect(log.locator("article.msg[tabindex='0']")).toContainText("second");

  // New messages arrive in the live region; reduced motion means no animations.
  await request.post(`/v1/chat/${ws}/channels/general/messages`, { headers: auth(bob.token), data: { message: "fourth, live" } });
  await expect(msg("fourth, live")).toBeVisible();
  const animated = await a.evaluate(() => [...document.querySelectorAll("*")].filter((el) => {
    const cs = getComputedStyle(el);
    return (cs.animationName !== "none" && parseFloat(cs.animationDuration) > 0.01) || parseFloat(cs.transitionDuration) > 0.01;
  }).length);
  expect(animated).toBe(0);
  // Toasts are announced through a status region that is always there.
  await expect(a.locator(".toast-region[role=status]")).toHaveCount(1);
});
