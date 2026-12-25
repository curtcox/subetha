import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auth, BASE, bootstrap, clerkJwt, postClerkHook } from "./helpers.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import type { Env } from "../src/types.ts";

const E = env as unknown as Env;
const link = (token: string, clerkToken: string) => SELF.fetch(`${BASE}/v1/clerk/link`, {
  method: "POST", headers: auth(token), body: JSON.stringify({ clerk_session_token: clerkToken }),
});

const remove = (token: string, id: string) => SELF.fetch(`${BASE}/v1/clerk/link/${id}`, { method: "DELETE", headers: auth(token) });
const signins = async (token: string) =>
  ((await (await SELF.fetch(`${BASE}/v1/clerk/link`, { headers: auth(token) })).json()) as { signins: { id: string; name: string | null }[] }).signins.map((s) => [s.id, s.name]);
const accountId = async (token: string) => ((await (await SELF.fetch(`${BASE}/v1/account`, { headers: auth(token) })).json()) as { id?: string }).id;

describe("linking Clerk to an existing account", () => {
  it("keeps the existing account and balance and allows both identities", async () => {
    const a = await bootstrap("dual-signin", 5);
    await linkDba(a.account_id, "acct_dual");
    const jwt = await clerkJwt("user_dual");
    expect((await SELF.fetch(`${BASE}/v1/account`, { headers: auth(jwt) })).status).toBe(404);
    expect((await link(a.token, jwt)).status).toBe(200);
    expect((await link(a.token, jwt)).status).toBe(200);
    for (const token of [a.token, jwt]) {
      const r = await SELF.fetch(`${BASE}/v1/account`, { headers: auth(token) });
      expect(await r.json()).toMatchObject({ id: a.account_id, handle: a.handle, balance_usd_micros: 5_000_000 });
      const status = await SELF.fetch(`${BASE}/v1/clerk/link`, { headers: auth(token) });
      expect(await status.json()).toMatchObject({ linked: true, clerk_id: "user_dual", signins: [{ id: "user_dual", current: token === jwt }] });
    }
    expect(await E.DB.prepare("SELECT account_id FROM dba_links WHERE dba_account = 'acct_dual'").first()).toEqual({ account_id: a.account_id });
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE account_id = ? AND action = 'clerk.link'").bind(a.account_id).first<{ n: number }>())?.n).toBe(1);
  });

  it("requires admin access and a verified personal session, never OAuth", async () => {
    const a = await bootstrap("link-proof");
    const jwt = await clerkJwt("user_linkproof");
    expect((await link("invalid", jwt)).status).toBe(401);
    expect((await link(a.token, "eyJ.invalid.jwt")).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { exp: 1 }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { typ: "at+jwt" }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { claims: { client_id: "client_1" } }))).status).toBe(401);
    expect((await link(a.token, await clerkJwt("user_linkproof", { claims: { org_id: "org_1", org_role: "org:admin" } }))).status).toBe(403);
    const scoped = await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["publish"] }) });
    expect((await link(((await scoped.json()) as { token: string }).token, jwt)).status).toBe(403);
    const device = await dbaDevice(await linkDba(a.account_id));
    expect((await dbaFetch(device, "/v1/clerk/link", { method: "POST", body: JSON.stringify({ clerk_session_token: jwt }) })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/clerk/link`, { method: "POST", headers: auth(a.token, { "signature-agent": '"https://chatgpt.com"' }), body: "{}" })).status).toBe(403);
  });

  it("does not merge two existing accounts", async () => {
    const a = await bootstrap("link-first");
    const b = await bootstrap("link-second");
    const jwt = await clerkJwt("user_already_linked");
    expect((await link(a.token, jwt)).status).toBe(200);
    expect((await link(b.token, jwt)).status).toBe(409);
    expect(await signins(b.token)).toEqual([]);
  });

  it("only one concurrent account can claim a Clerk identity", async () => {
    const a = await bootstrap("link-race-a");
    const b = await bootstrap("link-race-b");
    const jwt = await clerkJwt("user_link_race");
    const results = await Promise.all([link(a.token, jwt), link(b.token, jwt)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe("several sign-ins on one account", () => {
  it("Google and GitHub each open it, and removing one leaves the other and closes only its streams", async () => {
    const a = await bootstrap("two-signins", 5), topic = "@two-signins/t";
    const google = await clerkJwt("user_two_google", { claims: { email: "me@example.com" } }), github = await clerkJwt("user_two_github");
    expect((await link(a.token, google)).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/v1/clerk/link`, { method: "POST", headers: auth(google), body: JSON.stringify({ clerk_session_token: github, name: "GitHub (octo)" }) })).status).toBe(200);
    expect(await signins(google)).toEqual([["user_two_google", "me@example.com"], ["user_two_github", "GitHub (octo)"]]);
    expect(await Promise.all([google, github].map(accountId))).toEqual([a.account_id, a.account_id]);

    expect((await SELF.fetch(`${BASE}/v1/topics/${topic}`, { method: "PUT", headers: auth(a.token), body: "{}" })).status).toBe(201);
    const open = async (jwt: string) => {
      const ws = (await SELF.fetch(`${BASE}/${topic}/ws`, { headers: { ...auth(jwt), upgrade: "websocket" } })).webSocket!;
      const s = { closed: null as number | null };
      ws.addEventListener("close", (e) => { s.closed = e.code; });
      ws.accept();
      return s;
    };
    const [kept, ended] = [await open(google), await open(github)];
    expect((await remove(google, "user_two_github")).status).toBe(200);
    await expect.poll(() => ended.closed).toBe(4403);
    expect(kept.closed).toBeNull();
    expect(await accountId(google)).toBe(a.account_id);
    expect(await accountId(github)).toBeUndefined();
    expect((await remove(google, "user_two_github")).status).toBe(404);
  });

  it("never removes the last way in, whichever kind it is", async () => {
    const a = await bootstrap("last-way"), dba = await linkDba(a.account_id, "acct_lastway");
    expect(dba).toBeTruthy();
    const jwt = await clerkJwt("user_lastway");
    const unlink = (token: string) => SELF.fetch(`${BASE}/v1/dba/link`, { method: "DELETE", headers: auth(token) });
    expect((await link(a.token, jwt)).status).toBe(200);
    expect((await unlink(jwt)).status).toBe(200);
    const last = await remove(jwt, "user_lastway");
    expect(last.status).toBe(409);
    expect(((await last.json()) as { message: string }).message).toContain("last way to sign in");
    expect(await accountId(jwt)).toBe(a.account_id);

    // An API token opens the console too, for whoever holds one; one that expires doesn't count.
    const expiring = ((await (await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ scopes: ["admin"], expires_in_s: 3600 }) })).json()) as { token: string }).token;
    expect((await remove(expiring, "user_lastway")).status).toBe(409);
    expect((await remove(a.token, "user_lastway")).status).toBe(200);

    // The same for devicebasedauth.org, from a console it signed in to.
    await linkDba(a.account_id, "acct_lastway2");
    await E.DB.prepare("UPDATE tokens SET signin_dba_account = 'acct_lastway2' WHERE account_id = ?").bind(a.account_id).run();
    expect((await unlink(a.token)).status).toBe(409);
    expect(await E.DB.prepare("SELECT dba_account FROM dba_links WHERE account_id = ?").bind(a.account_id).first()).toEqual({ dba_account: "acct_lastway2" });
  });

  it("two removed at the same moment still leave one", async () => {
    const a = await bootstrap("both-at-once");
    const one = await clerkJwt("user_once_1"), two = await clerkJwt("user_once_2");
    await link(a.token, one);
    await link(a.token, two);
    const results = await Promise.all([remove(one, "user_once_2"), remove(two, "user_once_1")]);
    expect(results.map((r) => r.status)).toContain(200);
    expect(await signins(a.token)).toHaveLength(1);
  });

  it("keeps the account open when the provider deletes one of several, and takes its email from the first", async () => {
    const a = await bootstrap("one-deleted");
    await link(a.token, await clerkJwt("user_first_in"));
    await link(a.token, await clerkJwt("user_second_in"));
    const hook = (type: string, data: Record<string, unknown>) => postClerkHook({ type, data });
    const updated = (id: string, email: string) => hook("user.updated", { id, primary_email_address_id: "e", email_addresses: [{ id: "e", email_address: email }] });
    await updated("user_first_in", "first@example.com");
    await updated("user_second_in", "second@example.com");
    const row = () => E.DB.prepare("SELECT email, paused FROM accounts WHERE id = ?").bind(a.account_id).first();
    expect(await row()).toEqual({ email: "first@example.com", paused: 0 });

    expect((await hook("user.deleted", { id: "user_second_in" })).status).toBe(200);
    expect(await signins(a.token)).toEqual([["user_first_in", null]]);
    expect(await row()).toMatchObject({ paused: 0 });
    // The last one closes it, as it always has.
    expect((await hook("user.deleted", { id: "user_first_in" })).status).toBe(200);
    expect(await row()).toMatchObject({ paused: 1 });
  });
});
