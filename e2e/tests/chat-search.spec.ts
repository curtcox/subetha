// SubEtha Chat Phase 8 (CHAT_PLAN.md): search a workspace from the app. Results show where and
// who, with the matched words highlighted; one opens the message at its permalink. Private
// channels stay out of other members' results, and a search can become a feed.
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

test("search finds messages, highlights matches, and opens them at their permalink", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const ws = alice.handle;
  const api = (token: string, method: "post" | "put", path: string, data?: unknown) => request[method](path, { headers: auth(token), ...(data !== undefined ? { data } : {}) });
  expect((await api(alice.token, "post", "/v1/chat/workspaces", { name: "Search Co" })).status()).toBe(201);
  const invite = (await (await api(alice.token, "post", `/v1/chat/${ws}/invites`, {})).json()) as { code: string };
  expect((await api(bob.token, "post", `/v1/chat/${ws}/join`, { code: invite.code, handle: "bob" })).status()).toBe(201);
  expect((await api(alice.token, "post", `/v1/chat/${ws}/channels`, { name: "secret", private: true })).status()).toBe(201);

  const post = async (token: string, room: string, message: string, thread?: string) => {
    const r = await api(token, "post", `/v1/chat/${ws}/channels/${room}/messages`, { message, ...(thread ? { thread } : {}) });
    expect(r.status()).toBe(200);
    return ((await r.json()) as { id: string }).id;
  };
  // A long channel, so the hit isn't on screen when the channel opens.
  const target = await post(bob.token, "general", "The **quarterly** report is in the shared drive");
  await post(alice.token, "general", "thanks, reading the quarterly numbers now", target);
  for (let i = 0; i < 60; i++) await post(alice.token, "general", `filler message ${i}`);
  await post(alice.token, "secret", "quarterly bonus plans");

  const b = await chatAs(browser, bob);
  await b.goto(`/chat/@${ws}/general`);
  await expect(b.locator(".main .live-dot.on")).toBeVisible();

  // Indexing is asynchronous (a few milliseconds): search until it's there.
  await expect(async () => {
    await b.locator("#searchBox").fill("quarterly");
    await b.locator("#searchBox").press("Enter");
    await expect(b.locator("#searchResults .search-result")).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });

  // Bob sees #general's two, not #secret's; matches are marked.
  const results = b.locator("#searchResults .search-result");
  await expect(results.nth(0)).toContainText("in a thread");
  await expect(results.nth(0).locator("mark")).toHaveText("quarterly");
  await expect(results.nth(1)).toContainText("#general");
  await expect(results.nth(1)).toContainText("@bob");
  await expect(results.nth(1).locator(".snippet")).toHaveText("The quarterly report is in the shared drive");
  await expect(b.locator("#searchResults")).not.toContainText("bonus");

  // Modifiers narrow it; a mistake says what's wrong.
  await b.locator("#searchQuery").fill("quarterly from:@bob");
  await b.locator("#searchQuery").press("Enter");
  await expect(results).toHaveCount(1);
  await b.locator("#searchQuery").fill("quarterly has:gif");
  await b.locator("#searchQuery").press("Enter");
  await expect(b.getByRole("alert")).toContainText("has:gif");
  await b.locator("#searchQuery").fill("quarterly report");
  await b.locator("#searchQuery").press("Enter");
  await expect(results).toHaveCount(1);

  // The result opens the message where it is, highlighted.
  await results.first().locator("a").click();
  await expect(b).toHaveURL(new RegExp(`/chat/@${ws}/general/${target}$`));
  const hit = b.locator(`.main .msg[data-id="${target}"]`);
  await expect(hit).toBeVisible();
  await expect(hit).toHaveClass(/highlight/);

  // Alice, in #secret, finds all three; and saves the search as a feed.
  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/general`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  await a.locator("#searchBox").fill("quarterly");
  await a.locator("#searchBox").press("Enter");
  await expect(a.locator("#searchResults .search-result")).toHaveCount(3);
  await expect(a.locator("#searchResults")).toContainText("#secret");
  await a.getByRole("radio", { name: "Most relevant" }).click();
  await expect(a.getByRole("radio", { name: "Most relevant" })).toHaveAttribute("aria-checked", "true");
  await expect(a.locator("#searchResults .search-result")).toHaveCount(3);
  await a.locator("#searchFeedBtn").click();
  await expect(a.locator("#revealed code.feed-url")).toHaveCount(3);
  const json = (await a.locator('#revealed code.feed-url[data-format="json"]').textContent())!;
  const feed = (await (await request.get(json)).json()) as { items: { url: string; content_html: string }[] };
  expect(feed.items).toHaveLength(3);
  expect(feed.items.some((i) => i.content_html.includes("<mark>quarterly</mark>"))).toBe(true);
});

// CHAT_SEARCH_PLAN.md Phase 3: search every workspace from the app; results open in their own
// workspace, Back returns to the results, Home searches everywhere, and chips edit the query.
test("searches every workspace, opens a result in another, and Back returns to the results", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const bob = await bootstrap(request, 5);
  const [wa, wb] = [alice.handle, bob.handle];
  const api = (token: string, path: string, data: unknown) => request.post(path, { headers: auth(token), data });
  expect((await api(alice.token, "/v1/chat/workspaces", { name: "A" })).status()).toBe(201);
  expect((await api(bob.token, "/v1/chat/workspaces", { name: "B" })).status()).toBe(201);
  const invite = (await (await api(bob.token, `/v1/chat/${wb}/invites`, {})).json()) as { code: string };
  expect((await api(alice.token, `/v1/chat/${wb}/join`, { code: invite.code, handle: "alice" })).status()).toBe(201);
  const post = async (token: string, ws: string, message: string) => {
    const r = await api(token, `/v1/chat/${ws}/channels/general/messages`, { message });
    expect(r.status()).toBe(200);
    return ((await r.json()) as { id: string }).id;
  };
  await post(alice.token, wa, "the pelican lands at noon");
  const inB = await post(bob.token, wb, "a pelican sighting in B");

  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${wa}/general`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();
  const results = a.locator("#searchResults .search-result");
  // This workspace first (the default scope).
  await expect(async () => {
    await a.locator("#searchBox").fill("pelican");
    await a.locator("#searchBox").press("Enter");
    await expect(results).toHaveCount(1, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await expect(a).toHaveURL(new RegExp(`/chat/@${wa}/general\\?search=pelican$`));
  await expect(a.locator("#searchFeedBtn")).toBeVisible();

  // All workspaces: both, each naming its workspace; no feed across workspaces.
  await a.locator("#searchScopeAll").click();
  await expect(a.locator("#searchScopeAll")).toHaveAttribute("aria-checked", "true");
  await expect(async () => {
    await expect(results).toHaveCount(2, { timeout: 1000 });
  }).toPass({ timeout: 10_000 });
  await expect(a).toHaveURL(/search=pelican&scope=all$/);
  await expect(results.nth(0)).toContainText(`@${wb} · #general`);
  await expect(results.nth(1)).toContainText(`@${wa} · #general`);
  await expect(a.locator("#searchSearched")).toContainText(`@${wa}`);
  await expect(a.locator("#searchSearched")).toContainText(`@${wb}`);
  await expect(a.locator("#searchEncrypted")).toBeVisible();
  await expect(a.locator("#searchFeedBtn")).toHaveCount(0);

  // Opening the other workspace's result switches workspace; Back brings the results back.
  await results.nth(0).locator("a").click();
  await expect(a).toHaveURL(new RegExp(`/chat/@${wb}/general/${inB}$`));
  await expect(a.locator(`.main .msg[data-id="${inB}"]`)).toHaveClass(/highlight/);
  await a.goBack();
  await expect(a).toHaveURL(/search=pelican&scope=all$/);
  await expect(results).toHaveCount(2);

  // Chips: a filter from the menu edits the query; a typed qualifier shows as a chip, and removing it widens again.
  await a.locator("#searchAddFilter").selectOption("from:me");
  await expect(a.locator("#searchQuery")).toHaveValue("pelican from:me");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText(`@${wa}`);
  await a.locator("#searchQuery").fill(`pelican in:@${wb}`);
  await a.locator("#searchQuery").press("Enter");
  await expect(results).toHaveCount(1);
  await expect(results.first()).toContainText(`@${wb}`);
  await a.getByRole("button", { name: `Remove filter in:@${wb}` }).click();
  await expect(a.locator("#searchQuery")).toHaveValue("pelican");
  await expect(results).toHaveCount(2);

  // Closing the panel takes the search out of the address.
  await a.getByRole("region", { name: "Search" }).getByRole("button", { name: "Close" }).click();
  await expect(a).not.toHaveURL(/search=/);

  // Home searches every workspace.
  await a.goto("/chat/");
  await a.locator("#homeSearch").fill("pelican");
  await a.locator("#homeSearch").press("Enter");
  await expect(results).toHaveCount(2);
  await expect(a).toHaveURL(/\/chat\/\?search=pelican$/);
  await expect(a.locator("#searchScopeAll")).toHaveCount(0);
  await a.reload();
  await expect(results).toHaveCount(2);
});
