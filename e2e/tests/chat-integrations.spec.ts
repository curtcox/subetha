// SubEtha Chat Phase 7 exit (CHAT_PLAN.md): a Slack-format webhook posts unchanged, and the feeds
// pass validators. The incoming webhook is made in the app's Integrations panel; a script POSTs
// Slack's Block Kit payload to it, and the message renders in the channel. Feeds are checked by
// Python's feedparser (no bozo) when it's installed, by an XML parser, and against JSON Feed 1.1.
import { spawnSync } from "node:child_process";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { auth, bootstrap, type DevAccount } from "./helpers.ts";

const PYTHON = process.env.E2E_PYTHON ?? "python3";
const hasFeedparser = spawnSync(PYTHON, ["-c", "import feedparser"]).status === 0;

async function chatAs(browser: Browser, who: DevAccount): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await page.goto("/chat/");
  await page.locator("#token").fill(who.token);
  await page.locator("#tokenSignin").click();
  await expect(page.locator(".sidebar")).toBeVisible();
  return page;
}

/** feedparser's verdict on a feed document: its version and whether it found it malformed. */
function feedparse(body: string, contentType: string): { version: string; bozo: number; bozo_exception?: string; title: string; entries: { title: string; link: string; author?: string }[] } {
  const script = `import sys, json, feedparser
d = feedparser.parse(sys.stdin.buffer.read(), response_headers={"content-type": sys.argv[1]})
print(json.dumps({"version": d.version, "bozo": int(bool(d.bozo)), "bozo_exception": str(d.get("bozo_exception", "")) or None, "title": d.feed.get("title", ""),
  "entries": [{"title": e.get("title", ""), "link": e.get("link", ""), "author": e.get("author")} for e in d.entries]}))`;
  const r = spawnSync(PYTHON, ["-I", "-c", script, contentType], { input: body });
  if (r.status !== 0) throw new Error(r.stderr.toString());
  return JSON.parse(r.stdout.toString());
}

test("a Slack-format webhook posts unchanged, and the channel's feeds validate", async ({ browser, request, page: blank }) => {
  const alice = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: { name: "Hooks Inc" } })).status()).toBe(201);

  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${ws}/general`);
  await expect(a.locator(".main .live-dot.on")).toBeVisible();

  // An incoming webhook, made in the Integrations panel; its URL is shown once.
  await a.locator("#roomIntegrationsBtn").click();
  await expect(a.getByRole("heading", { name: "Webhooks in #general" })).toBeVisible();
  await a.locator("#addIncomingBtn").click();
  await a.locator("#hookForm input").first().fill("CI");
  await a.locator("#hookForm").getByRole("button", { name: "Create" }).click();
  const hookUrl = (await a.locator("#hookUrl").textContent())!;
  expect(hookUrl).toMatch(new RegExp(`/v1/chat/${ws}/hooks/shook_[a-z2-7]{32}$`));
  await expect(a.locator("#hookList li", { hasText: "CI" })).toContainText("incoming");

  // A script posts exactly what it would send Slack.
  const slack = {
    text: "fallback",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "Build *passed* for <https://ci.example.com/42|build 42> <!here>" } },
      { type: "context", elements: [{ type: "mrkdwn", text: "main · 3m 12s" }] },
    ],
  };
  const r = await request.post(hookUrl, { data: slack });
  expect(r.status()).toBe(200);
  expect(await r.text()).toBe("ok");

  // It renders like Slack would show it: bold, a link with its label, and @here.
  await a.goto(`/chat/@${ws}/general`);
  const posted = a.locator(".main .msg", { hasText: "Build" });
  await expect(posted).toBeVisible();
  await expect(posted.locator("strong")).toHaveText("passed");
  await expect(posted.locator('a[href="https://ci.example.com/42"]')).toHaveText("build 42");
  await expect(posted.locator(".mention", { hasText: "@here" })).toBeVisible();
  await expect(posted.locator("em")).toHaveText("main · 3m 12s");
  await expect(posted).not.toContainText("fallback");
  // A Slack error word for a malformed payload.
  const bad = await request.post(hookUrl, { headers: { "content-type": "application/json" }, data: "{nope" });
  expect([bad.status(), await bad.text()]).toEqual([400, "invalid_payload"]);

  // A feed of #general from the panel: three formats, each read without a session.
  await a.locator("#roomIntegrationsBtn").click();
  await a.locator("#feedRoomBtn").click();
  await expect(a.locator("#revealed code.feed-url")).toHaveCount(3);
  const urls = Object.fromEntries(await a.locator("#revealed code.feed-url").evaluateAll((els) => els.map((e) => [e.getAttribute("data-format"), e.textContent])));
  expect(Object.keys(urls).sort()).toEqual(["atom", "json", "rss"]);
  await expect(a.locator("#feedList li")).toHaveCount(1);

  const types: Record<string, RegExp> = { rss: /^application\/rss\+xml/, atom: /^application\/atom\+xml/, json: /^application\/feed\+json/ };
  const docs: Record<string, string> = {};
  const ctypes: Record<string, string> = {};
  for (const fmt of ["rss", "atom", "json"]) {
    const res = await request.get(urls[fmt]!, { headers: {} });
    expect(res.status(), fmt).toBe(200);
    expect(res.headers()["content-type"]).toMatch(types[fmt]!);
    docs[fmt] = await res.text();
    ctypes[fmt] = res.headers()["content-type"]!;
  }

  // XML well-formedness, checked by the browser's parser.
  for (const fmt of ["rss", "atom"]) {
    const errors = await blank.evaluate((xml) => new DOMParser().parseFromString(xml, "application/xml").getElementsByTagName("parsererror").length, docs[fmt]!);
    expect(errors, `${fmt} is well-formed XML`).toBe(0);
  }
  expect(docs.rss).toContain('<rss version="2.0"');
  expect(docs.atom).toContain('<feed xmlns="http://www.w3.org/2005/Atom"');

  // JSON Feed 1.1: required fields and item shape.
  const jf = JSON.parse(docs.json!) as { version: string; title: string; home_page_url?: string; feed_url?: string; items: { id: string; url?: string; content_html?: string; content_text?: string; date_published?: string; authors?: { name: string }[] }[] };
  expect(jf.version).toBe("https://jsonfeed.org/version/1.1");
  expect(typeof jf.title).toBe("string");
  expect(jf.feed_url).toBe(urls.json);
  expect(jf.items.length).toBeGreaterThan(0);
  for (const it of jf.items) {
    expect(typeof it.id).toBe("string");
    expect(it.content_html ?? it.content_text).toBeTruthy();
    if (it.date_published) expect(it.date_published).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/); // RFC 3339
  }
  const item = jf.items.find((i) => i.content_html?.includes("ci.example.com"))!;
  expect(item.content_html).toContain('<strong>passed</strong>');
  expect(item.content_html).toContain('<a href="https://ci.example.com/42">build 42</a>');
  expect(item.url).toContain(`/chat/@${ws}/general/`);

  // feedparser, the parser most feed readers trust, finds nothing malformed. (Its 6.0 releases
  // don't read JSON Feed; the checks above cover that.)
  if (hasFeedparser) {
    for (const fmt of ["rss", "atom"]) {
      const d = feedparse(docs[fmt]!, ctypes[fmt]!);
      expect(d.bozo, `${fmt}: ${d.bozo_exception}`).toBe(0);
      expect(d.version).toBe(fmt === "rss" ? "rss20" : "atom10");
      expect(d.entries.some((e) => e.link.includes(`/chat/@${ws}/general/`))).toBe(true);
    }
  } else test.info().annotations.push({ type: "skip", description: "feedparser isn't installed (pip install feedparser)" });

  // Revoking the feed stops it.
  await a.locator("#feedList li").getByRole("button", { name: "Revoke" }).click();
  await expect(a.locator("#feedList")).toHaveCount(0);
  expect((await request.get(urls.rss!)).status()).toBe(404);
});

test("a personal feed covers every workspace, is dated today, and stops when revoked", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5), bob = await bootstrap(request, 5);
  for (const who of [alice, bob]) expect((await request.post("/v1/chat/workspaces", { headers: auth(who.token), data: {} })).status()).toBe(201);
  const inv = await (await request.post(`/v1/chat/${bob.handle}/invites`, { headers: auth(bob.token), data: {} })).json() as { code: string };
  expect((await request.post(`/v1/chat/${bob.handle}/join`, { headers: auth(alice.token), data: { code: inv.code, handle: "alice" } })).status()).toBe(201);

  const a = await chatAs(browser, alice);
  await a.goto(`/chat/@${alice.handle}/general`);
  await a.locator("#roomIntegrationsBtn").click();
  await a.locator("#personalFeedBtn").click();
  const url = (await a.locator('#revealed .feed-url[data-format="json"]').textContent())!;
  expect(url).toMatch(/\/v1\/chat\/me\/feeds\/pfeed_[a-z2-7]{32}\/json$/);
  const row = a.locator("#personalFeedList li", { hasText: "My notifications" });
  await expect(row).toContainText(String(new Date().getFullYear()));

  // A mention in someone else's workspace turns up in it.
  expect((await request.post(`/v1/chat/${bob.handle}/channels/general/messages`, { headers: auth(bob.token), data: { message: "@alice over here" } })).status()).toBeLessThan(300);
  await expect.poll(async () => ((await (await request.get(url)).json()) as { items: { title: string }[] }).items.map((i) => i.title.split(":")[0])).toEqual([`@${bob.handle}`]);

  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(row).toHaveCount(0);
  expect((await request.get(url)).status()).toBe(404);
});
