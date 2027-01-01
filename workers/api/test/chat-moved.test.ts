// Chat at an address of its own (CHAT_ORIGIN_PLAN.md §6): with CHAT_MOVED, links point there, and the relay's
// /chat/ and invite links lead browsers on to it. Without it nothing changes, which every other chat test checks.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/types.ts";
import { auth, call, poll, until, type Json } from "./helpers.ts";
import { workspace } from "./chat.ts";

const E = env as unknown as Env, CHAT = "https://chat.example";
const MOVED = { CHAT_ORIGIN: CHAT, CHAT_MOVED: "1" };
const html = { accept: "text/html,*/*;q=0.8" };
const at = (path: string, headers: Record<string, string> = {}, vars: Partial<Env> = MOVED, method = "GET") =>
  app.request(E.BASE_URL + path, { method, headers }, { ...E, ...vars } as Env);

/** Tells a workspace's object too, which has an environment of its own. */
const moveWorkspace = (ws: string) => runInDurableObject(E.WORKSPACE.get(E.WORKSPACE.idFromName(ws)), (o) => { Object.assign(o, { env: { ...E, ...MOVED } }); });

it("leads the app's pages on, keeping path and query, and keeps its files for open tabs", async () => {
  for (const path of ["/chat/", "/chat/@acme", "/chat/@acme/general/01JD0000000000000000000000?reply=01JD0000000000000000000001", "/chat/?search=a%20b&scope=all"]) for (const method of ["GET", "HEAD"]) {
    const r = await at(path, html, MOVED, method);
    expect([r.status, r.headers.get("location"), r.headers.get("cache-control")]).toEqual([302, CHAT + path, "no-store"]);
  }
  expect((await at("/chat")).headers.get("location")).toBe(`${CHAT}/chat/`);
  // No path can lead anywhere else.
  expect(new URL((await at("/chat//evil.example/x")).headers.get("location")!).origin).toBe(CHAT);
  for (const path of ["/chat/assets/index-1.js", "/chat/manifest.webmanifest", "/chat-link/x", "/v1/health"]) expect((await at(path)).status, path).not.toBe(302);
  // An address for chat alone, as before the switch, changes nothing; nor does the switch without an address.
  for (const vars of [{ CHAT_ORIGIN: CHAT }, { CHAT_MOVED: "1" }, {}]) expect((await at("/chat/@acme", html, vars)).status).not.toBe(302);
});

it("sends a browser on from an invite, and answers agents, curl and link previews itself", async () => {
  const { owner } = await workspace("mov1");
  const invite = (await call(owner.token, "POST", "/v1/chat/mov1/invites", {})).body as Json;
  const path = new URL(invite.url).pathname;
  expect(invite.url).toBe(`${E.BASE_URL}${path}`);

  const page = await at(path, html), text = await page.text();
  expect(page.status).toBe(200);
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  expect(text).toContain(`<meta http-equiv="refresh" content="0; url=${CHAT}${path}">`);
  expect(text).toContain('property="og:title"');
  expect(text).toContain('id="invite-static"');
  expect(await (await at(path, html, {})).text()).not.toContain("http-equiv");

  const json = (await (await at(`${path}?format=json`)).json()) as Json;
  expect(json).toMatchObject({ url: invite.url, join: { url: invite.url }, next: { app: `${CHAT}/chat/@mov1`, mcp: `${E.BASE_URL}/mcp`, channels: `${E.BASE_URL}/v1/chat/mov1/channels` } });
  expect(await (await at(path)).text()).toContain(`curl -X POST ${invite.url}`);

  const dead = await at("/join/@mov1/inv_nope", html), says = await dead.text();
  expect(dead.status).toBe(404);
  expect(says).not.toContain("http-equiv");
  expect(says).toContain(`href="${CHAT}/chat/"`);
});

it("links messages to chat's address everywhere, while a feed's ids stay as they were", async () => {
  const { owner, bob } = await workspace("mov2");
  await moveWorkspace("mov2");
  const id = (await call(owner.token, "POST", "/v1/chat/mov2/channels/general/messages", { message: "@bob see #general about zebras" })).body.id as string;
  const link = `${CHAT}/chat/@mov2/general/${id}`, oldLink = `${E.BASE_URL}/chat/@mov2/general/${id}`;

  await until(async () => expect((await poll(bob.token, "@mov2/m-bob_inbox")).messages.at(-1)).toMatchObject({ click: link }));
  await until(async () => {
    const found = (await (await at("/v1/chat/mov2/search?q=zebras", auth(bob.token))).json()) as Json;
    expect(found.results[0]).toMatchObject({ permalink: link });
  });
  for (const [scope, want] of [[{ channel: "general" }, { id: oldLink, url: link }], [{ scope: "search", query: "zebras" }, { id: oldLink, url: link }], [{ scope: "inbox" }, { id: expect.stringContaining(`${E.BASE_URL}/chat/inbox/`), url: link }]] as const) {
    const feed = (await call(bob.token, "POST", "/v1/chat/mov2/feeds", scope)).body as Json;
    const doc = (await (await at(new URL(feed.urls.json).pathname)).json()) as Json;
    expect(doc.items[0], JSON.stringify(scope)).toMatchObject(want);
    expect(doc.home_page_url).toMatch(new RegExp(`^${CHAT}/chat/`));
    expect(doc.feed_url).toBe(feed.urls.json);
  }
});
