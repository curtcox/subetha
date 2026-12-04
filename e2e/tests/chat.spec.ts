// SubEtha Chat (apps/chat). Phase 2 exit: two people chat, reply in a thread and link a message,
// each in their own browser, with live updates between them. Phase 3 exit: upload a video and
// react with a custom emoji.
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

/** Types into a pane's composer (CodeMirror) the way a person does. */
async function type(page: Page, pane: ".main" | ".thread", text: string) {
  const editor = page.locator(`${pane} .composer .cm-content`);
  await editor.click();
  await editor.pressSequentially(text);
}

const message = (page: Page, pane: ".main" | ".thread", text: string) => page.locator(`${pane} .msg`, { hasText: text });

test("two people chat, reply in a thread and link a message", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;

  // Alice's workspace (a workspace is the owner's handle) and an invite for Bob.
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "E2E Corp" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };

  // Bob joins in the app with the code and lands in #general.
  const b = await chatAs(browser, bob);
  await b.locator("#joinWs").fill(ws);
  await b.locator("#joinCode").fill(invite.code);
  await b.locator("#joinBtn").click();
  await expect(b).toHaveURL(new RegExp(`/chat/@${ws}/general$`));
  await expect(b.locator("#roomTitle")).toHaveText("#general");
  await expect(b.locator(".main .live-dot.on")).toBeVisible();

  // Alice opens the workspace from her list.
  const a = await chatAs(browser, alice);
  await a.getByRole("link", { name: `@${ws}` }).first().click();
  await expect(a).toHaveURL(new RegExp(`/chat/@${ws}/general$`));
  await expect(a.locator(".main .live-dot.on")).toBeVisible();

  // She mentions Bob with autocomplete and references the channel; Bob sees it live.
  await type(a, ".main", `Hello @${bob.handle.slice(0, 8)}`);
  await a.locator(".cm-tooltip-autocomplete li", { hasText: `@${bob.handle}` }).click();
  await a.locator(".main .cm-content").pressSequentially("welcome to #gen");
  await expect(a.locator(".cm-tooltip-autocomplete li", { hasText: "#general" })).toBeVisible();
  await a.keyboard.press("Enter"); // accepts the completion
  await a.locator(".main .cm-content").pressSequentially("**really**");
  await expect(a.locator(".main .cm-content")).toHaveText(`Hello @${bob.handle} welcome to #general **really**`);
  await a.keyboard.press("Enter"); // sends
  await expect(a.locator(".main .cm-content")).not.toContainText("really"); // cleared (the placeholder shows)

  const hello = message(b, ".main", "Hello");
  await expect(hello).toBeVisible();
  await expect(hello.locator(".mention.me")).toHaveText(`@${bob.handle}`);
  await expect(hello.locator("a.chip")).toHaveText("#general");
  await expect(hello.locator("strong")).toHaveText("really");
  const helloId = (await hello.getAttribute("data-id"))!;
  expect(helloId).toMatch(/^[0-9A-Z]{26}$/);

  // Bob replies in the thread; Alice's channel shows the reply count and her thread pane the reply.
  await hello.hover();
  await hello.getByRole("button", { name: "Reply in thread" }).click();
  await expect(b.locator(".thread .msg").first()).toContainText("Hello");
  await type(b, ".thread", "Thanks, glad to be here");
  await b.keyboard.press("Enter");
  const reply = message(b, ".thread", "glad to be here");
  await expect(reply).toBeVisible();
  const replyId = (await reply.getAttribute("data-id"))!;

  const aliceHello = message(a, ".main", "Hello");
  await expect(aliceHello.locator(".thread-link")).toContainText("1 reply");
  await aliceHello.locator(".thread-link").click();
  await expect(message(a, ".thread", "glad to be here")).toBeVisible();
  await a.getByRole("button", { name: "Close thread" }).click();
  await expect(a.locator(".thread")).toHaveCount(0);

  // Bob links Alice's message in the channel (the permalink in its timestamp, pasted as a
  // `#general/ID` reference); Alice follows the link to the message.
  const permalink = await hello.locator("a.time").getAttribute("href");
  expect(permalink).toBe(`/chat/@${ws}/general/${helloId}`);
  await type(b, ".main", `Pinning this: #general/${helloId} `);
  await b.keyboard.press("Escape");
  await b.keyboard.press("Enter");
  const linking = message(a, ".main", "Pinning this");
  await expect(linking.locator("a.chip.ref")).toBeVisible();
  await linking.locator("a.chip.ref").click();
  await expect(a).toHaveURL(new RegExp(`/chat/@${ws}/general/${helloId}$`));
  await expect(a.locator(`.main .msg.highlight[data-id="${helloId}"]`)).toBeVisible();

  // A reply's permalink, opened fresh, loads the app (the relay serves /chat/ for deep links),
  // opens the thread and highlights the reply.
  const fresh = await (await browser.newContext()).newPage();
  await fresh.goto("/chat/");
  await fresh.evaluate((t) => localStorage.setItem("subetha.token", t), alice.token);
  await fresh.goto(`/chat/@${ws}/general/${helloId}?reply=${replyId}`);
  await expect(fresh.locator(`.thread .msg.highlight[data-id="${replyId}"]`)).toBeVisible();
  await expect(fresh.locator(`.main .msg[data-id="${helloId}"]`)).toBeVisible();

  // Edits and reactions reach the other person live.
  await reply.hover();
  await reply.getByRole("button", { name: "Edit" }).click();
  await b.getByLabel("Edit message").fill("Thanks, really glad to be here");
  await b.getByLabel("Edit message").press("Enter");
  await expect(fresh.locator(`.thread .msg[data-id="${replyId}"]`)).toContainText("really glad");
  await expect(fresh.locator(`.thread .msg[data-id="${replyId}"] .edited`)).toBeVisible();
  await aliceHello.hover();
  await aliceHello.getByRole("button", { name: "React with 👍" }).click();
  await expect(hello.locator(".reaction")).toContainText("👍 1");
});

/** Bytes made by the page itself: a short WebM recorded from a canvas, or a PNG. */
async function makeVideo(page: Page): Promise<Buffer> {
  const bytes = await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = 240;
    const g = c.getContext("2d")!;
    let i = 0;
    const paint = () => { g.fillStyle = `hsl(${(i++ * 37) % 360} 80% 50%)`; g.fillRect(0, 0, 320, 240); g.fillStyle = "#fff"; g.fillText(`frame ${i}`, 20, 40); };
    paint();
    const rec = new MediaRecorder(c.captureStream(15), { mimeType: "video/webm" });
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => chunks.push(e.data);
    const timer = setInterval(paint, 60);
    rec.start();
    await new Promise((r) => setTimeout(r, 1500));
    const stopped = new Promise((r) => { rec.onstop = r; });
    rec.stop();
    await stopped;
    clearInterval(timer);
    return [...new Uint8Array(await new Blob(chunks, { type: "video/webm" }).arrayBuffer())];
  });
  return Buffer.from(bytes);
}

async function makePng(page: Page, size: number): Promise<Buffer> {
  const bytes = await page.evaluate(async (n) => {
    const c = document.createElement("canvas");
    c.width = c.height = n;
    const g = c.getContext("2d")!;
    g.fillStyle = "#2f5bd8";
    g.beginPath();
    g.arc(n / 2, n / 2, n / 2 - 2, 0, Math.PI * 2);
    g.fill();
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/png"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, size);
  return Buffer.from(bytes);
}

test("upload a video and react with a custom emoji", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Media Corp" } })).status()).toBe(201);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: {} })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(bob.token), data: { code: invite.code } })).ok()).toBe(true);

  const b = await chatAs(browser, bob);
  await b.goto(`/chat/@${ws}/general`);
  await expect(b.locator(".main .live-dot.on")).toBeVisible();
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/general`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();

  // Alice attaches a video: it uploads at once (a chip shows it ready) and posts with her message.
  await a.locator(".main [data-testid=composer-files]").setInputFiles({ name: "demo.webm", mimeType: "video/webm", buffer: await makeVideo(a) });
  await expect(a.locator(".main .pending.ready", { hasText: "demo.webm" })).toBeVisible();
  await type(a, ".main", "Here's the demo");
  await a.keyboard.press("Enter");
  await expect(a.locator(".main .pending")).toHaveCount(0);

  // Bob gets it live, in a player (metadata only, no autoplay) that loads from the relay.
  const demo = message(b, ".main", "Here's the demo");
  const video = demo.locator("video");
  await expect(video).toBeVisible();
  expect(await video.getAttribute("src")).toMatch(new RegExp(`/file/[0-9a-z]{26}/demo\\.webm$`));
  expect(await video.getAttribute("autoplay")).toBeNull();
  expect(await video.getAttribute("width")).toBe("320");
  await expect(video).toHaveAttribute("poster", /\/file\/[0-9a-z]{26}\/demo-poster\.(webp|jpg)\?w=640$/);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(demo.locator(".att-caption")).toContainText("demo.webm");

  // Alice adds a custom emoji from the picker and uses it; Bob's app learns the new name.
  await a.locator(".main").getByRole("button", { name: "Insert emoji" }).click();
  await a.getByRole("button", { name: "Add a custom emoji…" }).click();
  await a.locator("#emojiName").fill("shipit");
  await a.locator("#emojiFile").setInputFiles({ name: "shipit.png", mimeType: "image/png", buffer: await makePng(a, 64) });
  await a.getByRole("button", { name: "Add :shipit:" }).click();
  await expect(a.locator(".toast")).toHaveText("Added :shipit:");
  // The picker stays open on the custom emoji tab.
  await expect(a.getByRole("tab", { name: "Custom emoji" })).toHaveAttribute("aria-selected", "true");
  await a.getByRole("option", { name: ":shipit:" }).click();
  await expect(a.locator(".main .cm-content")).toHaveText(":shipit: ");
  await a.locator(".main .cm-content").pressSequentially("Ready to ship");
  await a.keyboard.press("Enter");
  const ready = message(b, ".main", "Ready to ship");
  await expect(ready.locator('img.emoji.custom[alt=":shipit:"]')).toBeVisible();

  // Bob reacts to the video with it; Alice sees the reaction live.
  await demo.hover();
  await demo.getByRole("button", { name: "Add reaction" }).click();
  await b.getByLabel("Search emoji").fill("shipi");
  await b.getByRole("option", { name: ":shipit:" }).click();
  const aliceDemo = message(a, ".main", "Here's the demo");
  await expect(aliceDemo.locator('.reaction img.emoji.custom[alt=":shipit:"]')).toBeVisible();
  await expect(aliceDemo.locator(".reaction")).toHaveText(" 1");
  await expect(demo.locator(".reaction.mine")).toBeVisible();
});

test("chat deep links need a sign-in and come back after it", async ({ page }) => {
  await page.goto("/chat/@nobody/general");
  await expect(page.locator("#tokenSignin")).toBeVisible();
  await page.locator("#consoleSignin").click();
  await expect(page).toHaveURL(/\/console\/$/);
  expect(await page.evaluate(() => sessionStorage.getItem("subetha.returnTo"))).toBe("/chat/@nobody/general");
});
