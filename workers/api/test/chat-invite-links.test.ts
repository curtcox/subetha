// Invite links (spec/chat.md §3.2): /join/@ws/<code> answers browsers, agents and curl; POST joins
// as an existing account or creates one; funded invites hold the inviter's credit, give each joiner
// their share, and give back what nobody claimed.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auth, balance, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;
const E = env as unknown as { BASE_URL: string; WORKSPACE: DurableObjectNamespace };

async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const h: Record<string, string> = { "content-type": "application/json", accept: "application/json", ...headers };
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: token ? auth(token, h) : h, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {} };
}

/** An owner (with `credit` dollars) and their workspace. */
async function owner(ws: string, credit = 5) {
  const o = await bootstrap(ws, credit);
  expect((await call(o.token, "POST", "/v1/chat/workspaces", { name: `${ws} Inc` })).status).toBe(201);
  return o;
}

const path = (url: string) => new URL(url).pathname;

describe("invite links", () => {
  it("makes a URL that tells browsers, agents and curl how to join, without using the invite up", async () => {
    const o = await owner("lnk1");
    const inv = await call(o.token, "POST", "/v1/chat/lnk1/invites", { max_uses: 3 });
    expect(inv.status).toBe(201);
    expect(inv.body.url).toBe(`${E.BASE_URL}/join/@lnk1/${inv.body.code}`);
    expect(inv.body).toMatchObject({ state: "open", credit_usd_micros: 0 });
    const p = path(inv.body.url);

    // curl's default (*/*): plain text with the commands filled in.
    const text = await SELF.fetch(`${BASE}${p}`, { headers: { accept: "*/*" } });
    expect(text.status).toBe(200);
    expect(text.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(text.headers.get("cache-control")).toBe("no-store");
    expect(text.headers.get("referrer-policy")).toBe("no-referrer");
    const t = await text.text();
    expect(t).toContain("@lnk1 invited you to join lnk1 Inc (@lnk1) on SubEtha Chat, as a member.");
    expect(t).toContain(`curl -X POST ${inv.body.url} -d handle=YOUR-HANDLE`);
    expect(t).toContain(`${E.BASE_URL}/mcp`);
    expect(t).toContain("3 uses left");

    // Agents: JSON, by Accept or ?format=json.
    for (const r of [await SELF.fetch(`${BASE}${p}`, { headers: { accept: "application/json" } }), await SELF.fetch(`${BASE}${p}?format=json`)]) {
      expect(r.status).toBe(200);
      const j = (await r.json()) as Json;
      expect(j).toMatchObject({ type: "subetha.chat.invite", url: inv.body.url, workspace: "lnk1", invited_by: "lnk1", role: "member", kind: "human", uses_left: 3, member_count: 1 });
      expect(j.join).toMatchObject({ method: "POST", url: inv.body.url });
      expect(j.join.new_account.body.handle).toMatch(/required/);
    }

    // Browsers: HTML with the invite in its head (link previews) and the instructions in the page.
    const html = await SELF.fetch(`${BASE}${p}`, { headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
    expect(html.status).toBe(200);
    expect(html.headers.get("content-type")).toMatch(/^text\/html/);
    const h = await html.text();
    expect(h).toContain("<title>Join lnk1 Inc on SubEtha Chat</title>");
    expect(h).toContain('id="invite-static"');
    expect(h).toContain("noindex");

    // Looking never uses it up.
    const list = await call(o.token, "GET", "/v1/chat/lnk1/invites");
    expect(list.body.invites[0]).toMatchObject({ uses: 0 });
  });

  it("answers a dead link with 404 in every format", async () => {
    const o = await owner("lnk2");
    const inv = await call(o.token, "POST", "/v1/chat/lnk2/invites", { max_uses: 1 });
    await call(o.token, "DELETE", `/v1/chat/lnk2/invites/${inv.body.id}`);
    for (const p of [path(inv.body.url), "/join/@lnk2/inv_nope", "/join/@nobody-here/inv_nope", "/join/@Bad_WS/inv_x"]) {
      const text = await SELF.fetch(`${BASE}${p}`);
      expect(text.status).toBe(404);
      expect(await text.text()).toMatch(/invalid, used up, revoked or expired/);
      expect((await SELF.fetch(`${BASE}${p}?format=json`)).status).toBe(404);
      const html = await SELF.fetch(`${BASE}${p}`, { headers: { accept: "text/html" } });
      expect(html.status).toBe(404);
      expect(await html.text()).toContain("Invite link not valid");
    }
  });

  it("creates an account for someone with none, from JSON or a curl form, and its token works", async () => {
    const o = await owner("lnk3");
    const inv = await call(o.token, "POST", "/v1/chat/lnk3/invites", { max_uses: 5, kind: "agent" });
    const p = path(inv.body.url);

    // JSON (agents, the app).
    const r = await call(null, "POST", p, { handle: "lnk3-ada", name: "Ada", agent: "Claude" });
    expect(r.status).toBe(201);
    expect(r.body.token).toMatch(/^se_/);
    expect(r.body).toMatchObject({ account: { handle: "lnk3-ada" }, member: { handle: "lnk3-ada", role: "member", kind: "agent", agent: "Claude" }, credit_usd_micros: 0 });
    expect(r.body.links.app).toBe(`${E.BASE_URL}/chat/@lnk3`);
    // The token is the new account's (an unfunded invite gives it no credit: it tops up to do more).
    const whoami = await call(r.body.token, "GET", "/v1/account");
    expect(whoami.body).toMatchObject({ handle: "lnk3-ada", balance_usd_micros: 0 });
    const mine = await call(r.body.token, "GET", "/v1/chat/workspaces");
    expect(mine.status).toBe(402);
    expect(mine.body.links.deposit).toMatch(/\/console\/#tab=billing$/);

    // A curl form: the answer is text, with the token to export.
    const form = await SELF.fetch(`${BASE}${p}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "*/*" }, body: "handle=lnk3-bob" });
    expect(form.status).toBe(201);
    const ft = await form.text();
    expect(ft).toContain("Joined @lnk3 as @lnk3-bob (member).");
    expect(ft).toMatch(/export SUBETHA_TOKEN=se_\S+/);

    const list = await call(o.token, "GET", "/v1/chat/lnk3/invites");
    expect(list.body.invites[0]).toMatchObject({ uses: 2 });
  });

  it("refuses a new account without a handle, or with a taken one, and leaves no account behind", async () => {
    const o = await owner("lnk4");
    await bootstrap("lnk4-taken");
    const inv = await call(o.token, "POST", "/v1/chat/lnk4/invites", { max_uses: 1 });
    const p = path(inv.body.url);
    expect((await call(null, "POST", p, {})).status).toBe(400);
    expect((await call(null, "POST", p, { handle: "Not Valid" })).status).toBe(400);
    const taken = await call(null, "POST", p, { handle: "lnk4-taken" });
    expect(taken.status).toBe(409);
    expect(taken.body.message).toMatch(/taken/);
    // A member handle taken in the workspace is caught before any account is made.
    const dup = await call(null, "POST", p, { handle: "lnk4" });
    expect(dup.status).toBe(409);
    const row = await (env as unknown as { DB: D1Database }).DB.prepare("SELECT COUNT(*) AS n FROM accounts WHERE handle = 'lnk4' AND id != ?").bind(o.account_id).first<{ n: number }>();
    expect(row!.n).toBe(0);
    // The invite is still unused, and a good handle then works.
    expect((await call(null, "POST", p, { handle: "lnk4-new" })).status).toBe(201);
    // Used up now.
    expect((await call(null, "POST", p, { handle: "lnk4-late" })).status).toBe(404);
  });

  it("joins as an existing account when the request carries its token", async () => {
    const o = await owner("lnk5");
    const bob = await bootstrap("lnk5-bob");
    const inv = await call(o.token, "POST", "/v1/chat/lnk5/invites", { max_uses: 2 });
    const r = await call(bob.token, "POST", path(inv.body.url), { handle: "bob" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ member: { account: bob.account_id, handle: "bob" } });
    expect(r.body.token).toBeUndefined();
    expect((await call(bob.token, "POST", path(inv.body.url), {})).status).toBe(409);
    // A bad credential is an error, never a quiet new account.
    expect((await call("se_bogus_bogus", "POST", path(inv.body.url), { handle: "lnk5-x" })).status).toBe(401);
  });
});

describe("funded invites", () => {
  it("holds credit × uses from the inviter, gives each joiner their share, and returns the rest on revoke", async () => {
    const o = await owner("fnd1", 50);
    const before = await balance(o.token);
    const inv = await call(o.token, "POST", "/v1/chat/fnd1/invites", { max_uses: 3, credit_usd: 5 });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ credit_usd_micros: 5_000_000, max_uses: 3 });
    const held = before - (await balance(o.token));
    expect(held).toBeGreaterThanOrEqual(15_000_000);
    expect(held).toBeLessThan(15_010_000); // plus the request itself

    const p = path(inv.body.url);
    expect((await (await SELF.fetch(`${BASE}${p}?format=json`)).json() as Json).credit_usd_micros).toBe(5_000_000);
    expect(await (await SELF.fetch(`${BASE}${p}`)).text()).toContain("Includes $5.00 of credit");

    // A new account starts with the credit; so does an existing one, on top of what it had.
    const ada = await call(null, "POST", p, { handle: "fnd1-ada" });
    expect(ada.body.credit_usd_micros).toBe(5_000_000);
    expect(await balance(ada.body.token)).toBe(5_000_000);
    // Funded, the new account can use chat at once.
    const mine = await call(ada.body.token, "GET", "/v1/chat/workspaces");
    expect(mine.body.workspaces).toEqual([expect.objectContaining({ workspace: "fnd1", handle: "fnd1-ada" })]);
    const bob = await bootstrap("fnd1-bob", 1);
    expect((await call(bob.token, "POST", p, {})).status).toBe(201);
    expect(await balance(bob.token)).toBeGreaterThan(5_990_000);

    // One use left: revoking gives back its $5.
    const mid = await balance(o.token);
    const rev = await call(o.token, "DELETE", `/v1/chat/fnd1/invites/${inv.body.id}`);
    expect(rev.body).toMatchObject({ revoked: true, refunded_usd_micros: 5_000_000 });
    expect((await balance(o.token)) - mid).toBeGreaterThan(4_990_000);
    // Revoking again gives nothing more.
    expect((await call(o.token, "DELETE", `/v1/chat/fnd1/invites/${inv.body.id}`)).body.refunded_usd_micros).toBe(0);
  });

  it("returns unclaimed credit when the invite expires", async () => {
    const o = await owner("fnd2", 20);
    const inv = await call(o.token, "POST", "/v1/chat/fnd2/invites", { max_uses: 2, credit_usd: 2.5, expires_in_s: 3600 });
    expect(inv.status).toBe(201);
    await call(null, "POST", path(inv.body.url), { handle: "fnd2-ada" });
    const before = await balance(o.token);
    const stub = E.WORKSPACE.get(E.WORKSPACE.idFromName("fnd2"));
    await runInDurableObject(stub, async (_o, state) => { state.storage.sql.exec("UPDATE invites SET expires = ?", Math.floor(Date.now() / 1000) - 5); });
    await runDurableObjectAlarm(stub);
    expect((await balance(o.token)) - before).toBe(2_500_000);
    const list = await call(o.token, "GET", "/v1/chat/fnd2/invites");
    expect(list.body.invites[0]).toMatchObject({ state: "expired", uses: 1 });
    const after = await balance(o.token);
    await runDurableObjectAlarm(stub);
    expect(await balance(o.token)).toBe(after); // once only
  });

  it("limits funding: admin credentials, $25 a person, max_uses, the inviter's balance", async () => {
    const o = await owner("fnd3", 10);
    const tok = await call(o.token, "POST", "/v1/tokens", { scopes: ["topics", "publish:*", "subscribe:*"] });
    expect(tok.status).toBe(201);
    expect((await call(tok.body.token, "POST", "/v1/chat/fnd3/invites", { max_uses: 1, credit_usd: 1 })).status).toBe(403);
    expect((await call(tok.body.token, "POST", "/v1/chat/fnd3/invites", { max_uses: 1 })).status).toBe(201); // unfunded is fine
    expect((await call(o.token, "POST", "/v1/chat/fnd3/invites", { max_uses: 1, credit_usd: 25.01 })).status).toBe(400);
    expect((await call(o.token, "POST", "/v1/chat/fnd3/invites", { credit_usd: 1 })).status).toBe(400);
    expect((await call(o.token, "POST", "/v1/chat/fnd3/invites", { max_uses: 1, credit_usd: -1 })).status).toBe(400);
    const broke = await call(o.token, "POST", "/v1/chat/fnd3/invites", { max_uses: 3, credit_usd: 5 });
    expect(broke.status).toBe(402);
    expect(broke.body.message).toMatch(/holds \$15\.00/);
    // Nothing was made or held.
    expect((await call(o.token, "GET", "/v1/chat/fnd3/invites")).body.invites).toHaveLength(1);
  });

  it("gives back every unclaimed credit when the workspace is deleted", async () => {
    const o = await owner("fnd4", 20);
    await call(o.token, "POST", "/v1/chat/fnd4/invites", { max_uses: 2, credit_usd: 3 });
    const before = await balance(o.token);
    expect((await call(o.token, "DELETE", "/v1/chat/fnd4")).status).toBe(200);
    expect((await balance(o.token)) - before).toBeGreaterThan(5_990_000);
  });
});
