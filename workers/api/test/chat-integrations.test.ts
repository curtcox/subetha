// SubEtha Chat automation surfaces (spec/chat.md §9, CHAT_PLAN.md §8, Phase 7): feeds by token,
// incoming webhooks taking Slack's payloads, outgoing webhooks, and the lookup API.
import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/types.ts";
import { hmacSha256Hex } from "../src/crypto.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
type Json = Record<string, any>;
const OPERATOR = { "x-operator-token": "operator-test", "content-type": "application/json" };
const realFetch = globalThis.fetch;
// Anonymous requests (feed readers, webhook senders) are rate limited per IP: give each its own.
let ip = 0;
const anon = (h: Record<string, string> = {}) => ({ ...h, "cf-connecting-ip": `203.0.113.${(ip++ % 250) + 1}` });

async function call(token: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; text: string; headers: Headers }> {
  const h = token ? auth(token, { "content-type": "application/json" }) : anon({ "content-type": "application/json" });
  const r = await SELF.fetch(path.startsWith("http") ? path : `${BASE}${path}`, { method, headers: h, ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, headers: r.headers };
}
const operator = (mechanisms: Record<string, string | null>) => SELF.fetch(`${BASE}/v1/chat/operator/policy`, { method: "PUT", headers: OPERATOR, body: JSON.stringify({ mechanisms }) });
const history = async (token: string, ws: string, room = "channels/general") => (await call(token, "GET", `/v1/chat/${ws}/${room}/messages`)).body.messages as Json[];
const until = <T>(fn: () => Promise<T>) => vi.waitFor(fn, { timeout: 3000, interval: 25 });

afterEach(async () => {
  vi.unstubAllGlobals();
  await E.DB.prepare("DELETE FROM chat_operator_policy").run();
});

/** A workspace with Bob and a bot member (@hookbot, role and kind bot). */
async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  const bot = await bootstrap(`${ws}-bot`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5 });
  const botInv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { role: "bot", kind: "bot" });
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  expect((await call(bot.token, "POST", `/v1/chat/${ws}/join`, { code: botInv.body.code, handle: "hookbot" })).status).toBe(201);
  return { owner, bob, bot };
}

describe("feeds", () => {
  it("serve a channel as RSS, Atom and JSON Feed, by token, until revoked", async () => {
    const { bob } = await workspace("feed1");
    const first = await call(bob.token, "POST", "/v1/chat/feed1/channels/general/messages", { message: "**Ship it** on Friday <script>x</script> & :tada: #general" });
    await call(bob.token, "POST", "/v1/chat/feed1/channels/general/messages", { message: "Not for feeds", deny: ["feeds"] });
    await call(bob.token, "POST", "/v1/chat/feed1/channels/general/messages", { message: "a reply", thread: first.body.id });
    const made = await call(bob.token, "POST", "/v1/chat/feed1/feeds", { channel: "general" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ scope: "room", channel: "general", title: "#general in @feed1", created_by: "bob", revoked: false });
    expect(made.body.token).toMatch(/^sfeed_[a-z2-7]{32}$/);
    expect(made.body.urls.rss).toBe(`${E.BASE_URL}/v1/chat/feed1/feeds/${made.body.token}/rss`);

    const rss = await call(null, "GET", made.body.urls.rss);
    expect(rss.status).toBe(200);
    expect(rss.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    expect(rss.text).toMatch(/^<\?xml version="1.0" encoding="utf-8"\?>\n<rss version="2.0"/);
    expect(rss.text).toContain("<title>Ship it on Friday &lt;script&gt;x&lt;/script&gt; &amp; :tada: #general</title>");
    expect(rss.text).toContain(`<link>${E.BASE_URL}/chat/@feed1/general/${first.body.id}</link>`);
    // Content is escaped HTML: the message's markup can't become the reader's.
    expect(rss.text).toContain("&lt;strong&gt;Ship it&lt;/strong&gt; on Friday &amp;lt;script&amp;gt;x&amp;lt;/script&amp;gt; &amp;amp; 🎉");
    expect(rss.text).toContain("<dc:creator>@bob</dc:creator>");
    expect(rss.text).not.toContain("Not for feeds");
    expect(rss.text).not.toContain("a reply"); // replies live in the thread's feed
    expect(rss.text.match(/<item>/g)).toHaveLength(1);

    const atom = await call(null, "GET", made.body.urls.atom);
    expect(atom.headers.get("content-type")).toBe("application/atom+xml; charset=utf-8");
    expect(atom.text).toMatch(/<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">[\s\S]*<entry>[\s\S]*<content type="html">/);
    const json = await call(null, "GET", made.body.urls.json);
    expect(json.headers.get("content-type")).toBe("application/feed+json; charset=utf-8");
    expect(json.body).toMatchObject({
      version: "https://jsonfeed.org/version/1.1", title: "#general in @feed1", home_page_url: `${E.BASE_URL}/chat/@feed1/general`, feed_url: made.body.urls.json,
      items: [{ id: `${E.BASE_URL}/chat/@feed1/general/${first.body.id}`, content_text: "Ship it on Friday <script>x</script> & :tada: #general", authors: [{ name: "@bob" }] }],
    });
    expect(json.body.items[0].content_html).toContain(`<a href="${E.BASE_URL}/chat/@feed1/general">#general</a>`);
    expect(json.body.items[0].date_published).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    // Conditional GETs.
    const again = await SELF.fetch(made.body.urls.json, { headers: anon({ "if-none-match": json.headers.get("etag")! }) });
    expect(again.status).toBe(304);

    // A thread's feed.
    const thread = await call(bob.token, "POST", "/v1/chat/feed1/feeds", { channel: "general", thread: first.body.id });
    expect(thread.body.scope).toBe("thread");
    expect((await call(null, "GET", thread.body.urls.json)).body.items.map((i: Json) => i.content_text)).toContain("a reply");

    // Listing never shows tokens; revoking stops the URL.
    const list = await call(bob.token, "GET", "/v1/chat/feed1/feeds");
    expect(list.body.feeds).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toContain("sfeed_");
    expect((await call(bob.token, "DELETE", `/v1/chat/feed1/feeds/${made.body.id}`)).body.revoked).toBe(true);
    expect((await call(null, "GET", made.body.urls.rss)).status).toBe(404);
    expect((await call(null, "GET", `${BASE}/v1/chat/feed1/feeds/sfeed_${"a".repeat(32)}/rss`)).status).toBe(404);
    expect((await call(null, "GET", `${BASE}/v1/chat/feed1/feeds/${made.body.token}/html`)).status).toBe(404);
  });

  it("read as their member: no access, no feed; private channels need membership; the mechanism gates them", async () => {
    const { owner, bob } = await workspace("feed2");
    await call(owner.token, "POST", "/v1/chat/feed2/channels", { name: "secret", private: true });
    expect((await call(bob.token, "POST", "/v1/chat/feed2/feeds", { channel: "secret" })).status).toBe(404);
    const mine = await call(owner.token, "POST", "/v1/chat/feed2/feeds", { channel: "secret" });
    expect(mine.status).toBe(201);
    expect((await call(null, "GET", mine.body.urls.rss)).status).toBe(200);
    const bobs = await call(bob.token, "POST", "/v1/chat/feed2/feeds", { channel: "general" });
    // The workspace turns feeds off: existing URLs stop too.
    expect((await call(owner.token, "PUT", "/v1/chat/feed2/policy", { mechanisms: { feeds: "deny" } })).status).toBe(200);
    expect((await call(null, "GET", bobs.body.urls.rss)).status).toBe(403);
    expect((await call(bob.token, "POST", "/v1/chat/feed2/feeds", { channel: "general" })).body.error).toBe("mechanism_off");
    await call(owner.token, "PUT", "/v1/chat/feed2/policy", { mechanisms: { feeds: null } });
    expect((await call(null, "GET", bobs.body.urls.rss)).status).toBe(200);
    // A member who leaves takes their feeds with them.
    expect((await call(owner.token, "DELETE", "/v1/chat/feed2/members/bob")).status).toBe(200);
    expect((await call(null, "GET", bobs.body.urls.rss)).status).toBe(404);
  });

  it("serve a member's notifications", async () => {
    const { owner, bob } = await workspace("feed3");
    const inbox = await call(bob.token, "POST", "/v1/chat/feed3/feeds", { scope: "inbox" });
    expect(inbox.body).toMatchObject({ scope: "inbox", title: "@bob's notifications in @feed3" });
    await call(owner.token, "POST", "/v1/chat/feed3/channels/general/messages", { message: "@bob please review" });
    await until(async () => {
      const f = await call(null, "GET", inbox.body.urls.json);
      expect(f.body.items[0]).toMatchObject({ content_text: "@bob please review", authors: [{ name: "@feed3" }] });
      expect(f.body.items[0].url).toContain("/chat/@feed3/general/");
    });
  });
});

describe("incoming webhooks", () => {
  it("post a Slack payload unchanged, as their bot", async () => {
    const { owner, bob } = await workspace("hook1");
    expect((await call(bob.token, "POST", "/v1/chat/hook1/webhooks", { direction: "incoming", channel: "general" })).status).toBe(403);
    const made = await call(owner.token, "POST", "/v1/chat/hook1/webhooks", { direction: "incoming", channel: "general", bot: "hookbot", name: "CI" });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ direction: "incoming", channel: "general", bot: "hookbot", name: "CI" });
    expect(made.body.url).toMatch(new RegExp(`^${E.BASE_URL}/v1/chat/hook1/hooks/shook_[a-z2-7]{32}$`));
    const url = made.body.url.replace(E.BASE_URL, BASE);

    // The shape Slack's own docs and most CI tools send.
    const slack = {
      text: "Build *passed* for <https://ci.example.com/42|build 42> <!here>", username: "CI", icon_emoji: ":robot_face:",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "Build *passed* for <https://ci.example.com/42|build 42> <!here>" } },
        { type: "context", elements: [{ type: "mrkdwn", text: "main · 3m 12s" }] },
      ],
    };
    const r = await SELF.fetch(url, { method: "POST", headers: anon({ "content-type": "application/json" }), body: JSON.stringify(slack) });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("ok");
    const msgs = await history(bob.token, "hook1");
    const posted = msgs.find((m) => m.message?.startsWith("Build"))!;
    expect(posted).toMatchObject({ message: "Build **passed** for [build 42](https://ci.example.com/42) @here\n\n_main · 3m 12s_", content_type: "text/x-subetha-markdown", from: { handle: "hookbot", kind: "bot" }, mentions: ["here"] });

    // Legacy form posts (payload=…), thread replies, and SubEtha's own message field.
    const form = await SELF.fetch(url, { method: "POST", headers: anon({ "content-type": "application/x-www-form-urlencoded" }), body: new URLSearchParams({ payload: JSON.stringify({ text: "from a form", thread_ts: posted.id }) }).toString() });
    expect(await form.text()).toBe("ok");
    const thread = (await call(bob.token, "GET", `/v1/chat/hook1/channels/general/messages?thread=${posted.id}`)).body.messages as Json[];
    expect(thread.map((m) => m.message)).toContain("from a form");
    await SELF.fetch(url, { method: "POST", headers: anon({ "content-type": "application/json" }), body: JSON.stringify({ message: "*em*, not bold" }) });
    expect((await history(bob.token, "hook1")).map((m) => m.message)).toContain("*em*, not bold");

    // Slack's error words.
    const err = async (u: string, body: string, type = "application/json") => { const x = await SELF.fetch(u, { method: "POST", headers: anon({ "content-type": type }), body }); return [x.status, await x.text()]; };
    expect(await err(url, "{nope")).toEqual([400, "invalid_payload"]);
    expect(await err(url, JSON.stringify({ text: "  " }))).toEqual([400, "no_text"]);
    expect(await err(`${BASE}/v1/chat/hook1/hooks/shook_${"a".repeat(32)}`, JSON.stringify({ text: "x" }))).toEqual([404, "no_service"]);
    expect((await call(owner.token, "PATCH", `/v1/chat/hook1/webhooks/${made.body.id}`, { disabled: true })).body.disabled).toBe(true);
    expect(await err(url, JSON.stringify({ text: "x" }))).toEqual([403, "no_active_hooks"]);
    // Rotating gives a new URL; the old one stops.
    const rotated = await call(owner.token, "PATCH", `/v1/chat/hook1/webhooks/${made.body.id}`, { disabled: false, rotate: true });
    expect(rotated.body.url).not.toBe(made.body.url);
    expect(await err(url, JSON.stringify({ text: "x" }))).toEqual([404, "no_service"]);
    expect(await err(rotated.body.url.replace(E.BASE_URL, BASE), JSON.stringify({ text: "x" }))).toEqual([200, "ok"]);
    // Turning bots off in the channel stops the bot posting.
    await call(owner.token, "PUT", "/v1/chat/hook1/policy", { mechanisms: { bots_post: "deny" } });
    expect((await err(rotated.body.url.replace(E.BASE_URL, BASE), JSON.stringify({ text: "x" })))[0]).toBe(403);
    await call(owner.token, "PUT", "/v1/chat/hook1/policy", { mechanisms: { incoming_webhooks: "deny", bots_post: null } });
    expect(await err(rotated.body.url.replace(E.BASE_URL, BASE), JSON.stringify({ text: "x" }))).toEqual([403, "action_prohibited: Incoming webhooks (incoming_webhooks) is off in this workspace"]);
    expect((await call(bob.token, "GET", "/v1/chat/hook1/webhooks")).body.webhooks).toHaveLength(1);
    expect((await call(owner.token, "DELETE", `/v1/chat/hook1/webhooks/${made.body.id}`)).body.deleted).toBe(true);
  });
});

describe("outgoing webhooks", () => {
  it("are off until the channel allows them; then send signed events and post answers as their bot", async () => {
    const { owner, bob, bot } = await workspace("hook2");
    const def = { direction: "outgoing", channel: "general", url: "https://out.example.com/hook", bot: "hookbot" };
    expect((await call(owner.token, "POST", "/v1/chat/hook2/webhooks", def)).body.error).toBe("mechanism_off");
    expect((await call(owner.token, "POST", "/v1/chat/hook2/webhooks", { ...def, url: "http://10.0.0.1/x" })).status).toBe(403); // policy first
    await operator({ outgoing_webhooks: "allow" });
    expect((await call(owner.token, "POST", "/v1/chat/hook2/webhooks", { ...def, url: "http://10.0.0.1/x" })).status).toBe(400);
    const made = await call(owner.token, "POST", "/v1/chat/hook2/webhooks", def);
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ direction: "outgoing", format: "subetha", kinds: ["post", "reply"], triggers: [] });
    const secret = made.body.secret as string;

    const seen: { body: string; headers: Headers }[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://out.example.com/")) return realFetch(input, init);
      seen.push({ body: String(init?.body), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ text: "Got it, *thanks*" }), { headers: { "content-type": "application/json" } });
    });
    const posted = await call(bob.token, "POST", "/v1/chat/hook2/channels/general/messages", { message: "deploy **now**" });
    await until(async () => expect(seen).toHaveLength(1));
    const ev = JSON.parse(seen[0]!.body);
    expect(ev).toMatchObject({ type: "chat.message", webhook: made.body.id, workspace: "hook2", channel: "general", id: posted.body.id, kind: "post", message: "deploy **now**", content_type: "text/x-subetha-markdown", user: { handle: "bob" } });
    expect(ev.permalink).toBe(`${E.BASE_URL}/chat/@hook2/general/${posted.body.id}`);
    const [t, v1] = seen[0]!.headers.get("x-subetha-signature")!.split(",").map((x) => x.split("=")[1]!);
    expect(v1).toBe(await hmacSha256Hex(secret, `${t}.${seen[0]!.body}`));
    // The answer is posted as the bot, which doesn't trigger the webhook again.
    await until(async () => expect((await history(bob.token, "hook2")).find((m) => m.message === "Got it, **thanks**")).toMatchObject({ from: { handle: "hookbot" } }));
    expect(seen).toHaveLength(1);
    // Bots never trigger outgoing webhooks.
    await call(bot.token, "POST", "/v1/chat/hook2/channels/general/messages", { message: "bot says hi" });
    // Messages can opt out.
    await call(bob.token, "POST", "/v1/chat/hook2/channels/general/messages", { message: "private-ish", deny: ["outgoing_webhooks"] });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen).toHaveLength(1);

    // Slack's legacy format, with trigger words.
    await call(owner.token, "PATCH", `/v1/chat/hook2/webhooks/${made.body.id}`, { format: "slack", triggers: ["!build"] });
    await call(bob.token, "POST", "/v1/chat/hook2/channels/general/messages", { message: "no trigger here" });
    await call(bob.token, "POST", "/v1/chat/hook2/channels/general/messages", { message: "!build main" });
    await until(async () => expect(seen).toHaveLength(2));
    expect(seen[1]!.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(seen[1]!.body))).toMatchObject({ token: secret, team_domain: "hook2", channel_name: "general", user_name: "bob", text: "!build main", trigger_word: "!build" });
  });

  it("retry failures from the workspace's alarm, then disable after too many", async () => {
    const { owner, bob } = await workspace("hook3");
    await operator({ outgoing_webhooks: "allow" });
    const made = await call(owner.token, "POST", "/v1/chat/hook3/webhooks", { direction: "outgoing", channel: "general", url: "https://out.example.com/flaky" });
    let calls = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).startsWith("https://out.example.com/")) return realFetch(input, init);
      calls++;
      return calls === 1 ? new Response("busy", { status: 503 }) : new Response("", { status: 204 });
    });
    await call(bob.token, "POST", "/v1/chat/hook3/channels/general/messages", { message: "hello" });
    await until(async () => expect((await call(owner.token, "GET", "/v1/chat/hook3/webhooks")).body.webhooks[0].last_status).toBe("HTTP 503"));
    // The retry is due in 10 s: run the alarm as if it were.
    const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("hook3"));
    const { runInDurableObject } = await import("cloudflare:test");
    await runInDurableObject(stub, async (_o, st) => { st.storage.sql.exec("UPDATE hook_queue SET due = 0"); });
    await runDurableObjectAlarm(stub);
    expect(calls).toBe(2);
    expect((await call(owner.token, "GET", "/v1/chat/hook3/webhooks")).body.webhooks[0]).toMatchObject({ last_status: "ok (HTTP 204)", failures: 0, disabled: false });
    // A 4xx isn't retried and counts as a failure.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => String(input instanceof Request ? input.url : input).startsWith("https://out.example.com/") ? new Response("gone", { status: 410 }) : realFetch(input, init));
    await call(bob.token, "POST", "/v1/chat/hook3/channels/general/messages", { message: "again" });
    await until(async () => expect((await call(owner.token, "GET", "/v1/chat/hook3/webhooks")).body.webhooks[0]).toMatchObject({ last_status: "HTTP 410", failures: 1 }));
    expect(await runInDurableObject(stub, async (_o, st) => st.storage.sql.exec("SELECT COUNT(*) AS n FROM hook_queue").one().n)).toBe(0);
    // Withdrawing the channel's permission stops deliveries at once.
    await operator({ outgoing_webhooks: null });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => { if (String(input instanceof Request ? input.url : input).startsWith("https://out.example.com/")) calls++; return realFetch(input, init); });
    await call(bob.token, "POST", "/v1/chat/hook3/channels/general/messages", { message: "not sent" });
    await until(async () => expect((await call(owner.token, "GET", "/v1/chat/hook3/webhooks")).body.webhooks[0].last_status).toMatch(/^not sent: Outgoing webhooks/));
    expect(calls).toBe(2);
  });
});

describe("lookup API", () => {
  it("completes mentions, channels, emoji and commands", async () => {
    const { owner } = await workspace("look1");
    await call(owner.token, "POST", "/v1/chat/look1/channels", { name: "general-chat", description: "Chit-chat" });
    const q = async (s: string, extra = "") => (await call(owner.token, "GET", `/v1/chat/look1/complete?q=${encodeURIComponent(s)}${extra}`)).body;
    expect((await q("@b")).items.map((i: Json) => i.insert)).toEqual(["@bob"]);
    expect((await q("@h")).items.map((i: Json) => i.insert)).toEqual(["@hookbot", "@here"]);
    const chans = await q("#gen");
    expect(chans).toMatchObject({ kind: "channel", query: "gen", start: 0, end: 4 });
    expect(chans.items.map((i: Json) => i.insert)).toEqual(["#general", "#general-chat"]);
    expect(chans.items[1]).toMatchObject({ description: "Chit-chat", url: `${E.BASE_URL}/chat/@look1/general-chat` });
    expect((await q(":tad")).items[0]).toMatchObject({ insert: ":tada:", label: "🎉 :tada:" });
    expect((await q("/rem")).items.map((i: Json) => i.insert)).toContain("/remind ");
    // A whole draft with the cursor in it.
    const text = "hi @bo and `#gen`";
    expect((await call(owner.token, "GET", `/v1/chat/look1/complete?text=${encodeURIComponent(text)}&offset=6`)).body).toMatchObject({ kind: "mention", items: [{ insert: "@bob" }] });
    expect((await call(owner.token, "GET", `/v1/chat/look1/complete?text=${encodeURIComponent(text)}&offset=15`)).body).toEqual({ kind: null, items: [] });
    expect((await call(owner.token, "GET", "/v1/chat/look1/complete?text=x&offset=9")).status).toBe(400);
  });

  it("completes /command arguments for registered and built-in commands", async () => {
    const { owner } = await workspace("look2");
    await call(owner.token, "POST", "/v1/chat/look2/channels", { name: "ops", description: "Ops room" });
    await call(owner.token, "PUT", "/v1/chat/look2/commands/deploy", {
      description: "Deploy the app",
      handler: { type: "topic" },
      args: {
        type: "object",
        properties: {
          env: { type: "string", enum: ["staging", "prod"], description: "Target environment" },
          force: { type: "boolean", description: "Skip checks" },
        },
        required: ["env"],
      },
    });
    const q = async (s: string) => (await call(owner.token, "GET", `/v1/chat/look2/complete?q=${encodeURIComponent(s)}`)).body;
    expect(await q("/deploy ")).toMatchObject({
      kind: "command_arg", query: "", start: 8, end: 8,
      items: [
        { label: "staging", insert: "staging", detail: "env · required", description: "Target environment" },
        { label: "prod", insert: "prod", detail: "env · required", description: "Target environment" },
        { label: "env=", insert: "env=", detail: "staging|prod · required" },
        { label: "force=", insert: "force=", detail: "boolean" },
      ],
    });
    expect((await q("/deploy env=st")).items.map((i: Json) => i.insert)).toEqual(["staging"]);
    expect((await q("/deploy force=true ")).items.map((i: Json) => i.insert)).toEqual(["staging", "prod", "env="]);
    expect((await call(owner.token, "GET", `/v1/chat/look2/complete?text=${encodeURIComponent("/deploy env=st force=true")}&offset=14`)).body).toMatchObject({
      kind: "command_arg", query: "st", start: 12, end: 14, items: [{ insert: "staging" }],
    });
    expect((await q("/join ")).items.map((i: Json) => i.insert)).toEqual(["#general", "#ops"]);
    expect((await q("/invite b")).items.map((i: Json) => i.insert)).toEqual(["@bob"]);
    expect((await q("/remind in 2")).items.map((i: Json) => i.insert)).toEqual(["20m ", "2h "]);
    expect((await q("/search has:i")).items.map((i: Json) => i.insert)).toEqual(["has:image"]);
  });
});

describe("world-readable channels (public_read) and anonymous feeds", () => {
  it("allows anonymous reads and RSS/Atom/JSON feeds on public_read channels, and revokes them when made private", async () => {
    const { owner } = await workspace("pub1");

    // Private or encrypted channels cannot be world-readable.
    expect((await call(owner.token, "POST", "/v1/chat/pub1/channels", { name: "bad1", private: true, public_read: true })).status).toBe(400);
    expect((await call(owner.token, "POST", "/v1/chat/pub1/channels", { name: "bad2", encrypted: true, public_read: true })).status).toBe(400);

    // Create a world-readable channel and post messages (including one that denies feeds).
    const created = await call(owner.token, "POST", "/v1/chat/pub1/channels", { name: "news", public_read: true, description: "Release announcements" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "news", private: false, public_read: true });
    expect((await call(owner.token, "POST", "/v1/chat/pub1/channels/news/messages", { message: "SubEtha v2 is live!" })).status).toBe(200);
    expect((await call(owner.token, "POST", "/v1/chat/pub1/channels/news/messages", { message: "off the feed", deny: ["feeds"] })).status).toBe(200);

    // Regular (non-public_read) #general still rejects anonymous reads and feeds.
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/general`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/general/messages`)).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/general/feed/rss`)).status).toBe(404);

    // Anonymous callers can read #news metadata and history without credentials.
    const meta = await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news`);
    expect(meta.status).toBe(200);
    expect(await meta.json()).toMatchObject({ name: "news", public_read: true, description: "Release announcements" });
    const hist = await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/messages`);
    expect(hist.status).toBe(200);
    expect(((await hist.json()) as { messages: Json[] }).messages.some((m) => m.message === "SubEtha v2 is live!")).toBe(true);

    // Anonymous RSS, Atom, and JSON feeds work with public caching and ETag, omitting deny: ["feeds"] messages.
    const rss = await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/feed/rss.xml`);
    expect(rss.status).toBe(200);
    expect(rss.headers.get("content-type")).toContain("application/rss+xml");
    expect(rss.headers.get("cache-control")).toContain("public");
    const rssText = await rss.text();
    expect(rssText).toContain("SubEtha v2 is live!");
    expect(rssText).not.toContain("off the feed");
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/feed/rss.xml`, { headers: { "if-none-match": rss.headers.get("etag")! } })).status).toBe(304);

    const atom = await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/feed/atom`);
    expect(atom.status).toBe(200);
    expect(atom.headers.get("content-type")).toContain("application/atom+xml");
    expect(await atom.text()).toContain("SubEtha v2 is live!");

    const jf = await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/feed/json`);
    expect(jf.status).toBe(200);
    const jBody = (await jf.json()) as { title: string; items: { content_text?: string }[] };
    expect(jBody.title).toContain("#news");
    expect(jBody.items).toHaveLength(1);
    expect(jBody.items[0]!.content_text).toContain("SubEtha v2 is live!");

    // Making the channel private automatically turns off public_read and revokes anonymous access & feeds.
    const madePrivate = await call(owner.token, "PATCH", "/v1/chat/pub1/channels/news", { private: true });
    expect(madePrivate.status).toBe(200);
    expect(madePrivate.body).toMatchObject({ private: true, public_read: false, changed: { private: true, public_read: false } });
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news`)).status).toBe(401);
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/messages`)).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/chat/pub1/channels/news/feed/json`)).status).toBe(404);
  });
});
