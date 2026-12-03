// Leaked tokens forwarded by devicebasedauth.org (device-based-auth STATUS B12 GH8, spec/leaked-keys.md).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signLeakedKeys } from "../src/vendor/devicebasedauth/leaked-keys.js";
import { dbaSigner, DBA_ISSUER } from "./dba.ts";
import { auth, bootstrap, BASE } from "./helpers.ts";

let n = 0;
async function notice(tokens: string[], overrides: Record<string, unknown> = {}) {
  return signLeakedKeys({ iss: DBA_ISSUER, aud: "subetha.us", jti: `leak_${++n}`, iat: Math.floor(Date.now() / 1000), keys: tokens.map((token) => ({ token, type: "subetha_token", url: "https://github.com/o/r/blob/main/.env", source: "content" })), ...overrides }, await dbaSigner());
}
const deliver = (body: string) => SELF.fetch(`${BASE}/v1/dba/leaked-keys`, { method: "POST", headers: { "content-type": "application/jwt" }, body });
const whoami = (token: string) => SELF.fetch(`${BASE}/v1/account`, { headers: auth(token) });

describe("leaked tokens from devicebasedauth.org (GH8)", () => {
  it("revokes a matching token and labels look-alikes", async () => {
    const a = await bootstrap("leaked1", 1);
    expect((await whoami(a.token)).status).toBe(200);
    const wrongSecret = a.token.replace(/_[a-z2-7]{32}$/, `_${"a".repeat(32)}`);
    const unknown = `se_${"b".repeat(16)}_${"c".repeat(32)}`;
    const r = await deliver(await notice([a.token, wrongSecret, unknown, "crk_not_ours"]));
    expect(r.status).toBe(200);
    expect(((await r.json()) as { results: Array<{ label: string }> }).results.map((x) => x.label)).toEqual(["true_positive", "false_positive", "false_positive", "false_positive"]);
    expect((await whoami(a.token)).status).toBe(401);
    const again = await deliver(await notice([a.token]));
    expect(((await again.json()) as { results: unknown }).results).toEqual([{ label: "true_positive" }]);
  });

  it("refuses notices for another site, stale or unsigned", async () => {
    const a = await bootstrap("leaked2", 1);
    expect((await deliver(await notice([a.token], { aud: "cronly.org" }))).status).toBe(401);
    expect((await deliver(await notice([a.token], { iat: Math.floor(Date.now() / 1000) - 3600 }))).status).toBe(401);
    expect((await deliver("eyJhbGciOiJub25lIn0.e30.")).status).toBe(401);
    expect((await whoami(a.token)).status).toBe(200);
  });
});
