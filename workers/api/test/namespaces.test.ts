// Namespaces (spec §1.4): "@handle/<prefix>_*" in API token scopes, publishable tokens and
// devicebasedauth.org grant resources, and "@me/" in grant resources for the linked account's handle.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { scopeAllows, validateScopes } from "../src/auth.ts";
import { resolveGrants } from "../src/dba.ts";
import { resourceMatches } from "../src/vendor/devicebasedauth/grants.js";
import vectors from "../../../spec/vectors/scopes.json";

const E = env as unknown as { DB: D1Database; CACHE: KVNamespace };
const post = (device: Awaited<ReturnType<typeof dbaDevice>>, topic: string, message: string) => dbaFetch(device, `/${topic}`, { method: "POST", body: message });
const createToken = (token: string, body: unknown) => SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });

describe("namespace scopes on API tokens", () => {
  it("accept @handle/<prefix>_* and match only that prefix, never a longer namespace", () => {
    expect(validateScopes(["publish:@alice/pages_*", "subscribe:@alice/pages-pro_*"])).toHaveLength(2);
    for (const bad of ["publish:@alice/pages*", "publish:@alice/pa_ges_*", "publish:@alice/_*", "publish:@Alice/pages_*", "publish:@me/pages_*x", "publish:pages_*"]) {
      expect(() => validateScopes([bad]), bad).toThrow();
    }
    const scopes = ["publish:@alice/pages_*"];
    expect(scopeAllows(scopes, "publish", "@alice/pages_notes")).toBe(true);
    expect(scopeAllows(scopes, "publish", "@alice/pages-pro_x")).toBe(false);
    expect(scopeAllows(scopes, "publish", "@alice/pagesx")).toBe(false);
    expect(scopeAllows(scopes, "publish", "@bob/pages_notes")).toBe(false);
    expect(scopeAllows(scopes, "subscribe", "@alice/pages_notes")).toBe(false);
    // The forms that already worked still do.
    expect(scopeAllows(["publish:@alice/*"], "publish", "@alice/pages-pro_x")).toBe(true);
    expect(scopeAllows(["publish:@alice/door"], "publish", "@alice/door")).toBe(true);
    expect(scopeAllows(["publish:@alice/door"], "publish", "@alice/doorbell")).toBe(false);
  });

  it("work end to end, and a publishable token may be bound to one namespace but not to a whole handle", async () => {
    const a = await bootstrap("nsalice", 1);
    const r = await createToken(a.token, { scopes: ["publish:@nsalice/pages_*"] });
    expect(r.status).toBe(201);
    const { token } = (await r.json()) as { token: string };
    expect((await SELF.fetch(`${BASE}/@nsalice/pages_notes`, { method: "POST", body: "hi", headers: auth(token) })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/@nsalice/pages-pro_x`, { method: "POST", body: "hi", headers: auth(token) })).status).toBe(403);

    expect((await createToken(a.token, { scopes: ["subscribe:@nsalice/pages_*"], origins: ["https://app.example"], daily_cap_usd: 0.1 })).status).toBe(201);
    expect((await createToken(a.token, { scopes: ["subscribe:@nsalice/*"], origins: ["https://app.example"], daily_cap_usd: 0.1 })).status).toBe(400);
  });

  it("reserve the handle \"me\"", async () => {
    const r = await SELF.fetch(`${BASE}/v1/dev/bootstrap`, { method: "POST", body: JSON.stringify({ secret: "test-secret", handle: "me" }) });
    expect(r.status).toBe(409);
  });
});

describe("namespace and @me/ resources in devicebasedauth.org grants", () => {
  it("@handle/<prefix>_* grants reach that namespace and nothing else", async () => {
    const a = await bootstrap("nsdba", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@nsdba/pages_*"] }] });
    expect((await post(device, "@nsdba/pages_notes", "in")).status).toBe(200);
    expect((await post(device, "@nsdba/pages-pro_x", "out")).status).toBe(403);
    expect((await post(device, "@nsdba/other", "out")).status).toBe(403);
    expect((await dbaFetch(device, "/@nsdba/pages_notes/json?poll=1")).status).toBe(200);
    expect((await dbaFetch(device, "/@nsdba/pages-pro_x/json?poll=1")).status).toBe(403);
  });

  it("@me/ resolves to the linked account's handle", async () => {
    const a = await bootstrap("nsme", 1);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@me/pages_*"] }] });
    expect((await post(device, "@nsme/pages_notes", "in")).status).toBe(200);
    expect((await post(device, "@nsme/pages-pro_x", "out")).status).toBe(403);
    expect((await dbaFetch(device, "/@nsme/pages_notes/json?poll=1")).status).toBe(200);
    // "@me/" is never a literal handle, so it can't reach another account's topics either.
    expect((await post(device, "@nsother/pages_notes", "out")).status).toBe(403);
  });

  it("@me/ matches nothing while the account has no handle, and the handle once it's set", async () => {
    const a = await bootstrap("nsnohandle", 1);
    await E.DB.prepare("UPDATE accounts SET handle = NULL WHERE id = ?").bind(a.account_id).run();
    await E.CACHE.delete(`acct:${a.account_id}`);
    const device = await dbaDevice(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish"], resources: ["@me/pages_*"] }] });
    expect((await post(device, "@nsnohandle/pages_notes", "no handle")).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(a.token), body: JSON.stringify({ handle: "nslater" }) })).status).toBe(200);
    expect((await post(device, "@nslater/pages_notes", "now")).status).toBe(200);
  });

  it("devicebasedauth.org's own resource matching agrees with the scope vectors for every valid pattern", () => {
    for (const c of vectors.matches) expect(resourceMatches(c.pattern, c.topic), `${c.pattern} ~ ${c.topic}`).toBe(c.match);
  });

  it("resolveGrants rewrites only resources that start with @me/", () => {
    const grants = [
      { actions: ["subetha:publish"], resources: ["@me/pages_*", "@me/*", "@me/door", "@meg/x", "@m*", "*"] },
      { actions: ["subetha:subscribe"] },
    ];
    expect(resolveGrants(grants, "alice")).toEqual([
      { actions: ["subetha:publish"], resources: ["@alice/pages_*", "@alice/*", "@alice/door", "@meg/x", "@m*", "*"] },
      { actions: ["subetha:subscribe"] },
    ]);
    expect((resolveGrants(grants, null) as { resources?: string[] }[])[0]!.resources!.slice(0, 3).every((r) => r.startsWith("!unresolved:"))).toBe(true);
  });
});
