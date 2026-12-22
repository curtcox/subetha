// `subetha whoami` with a token that may not read the account still says what the token itself is
// (^own-credential-expiry).
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

const EXPIRES = Date.UTC(2027, 0, 2);
async function whoami(account: Response, ...flags: string[]) {
  const out: string[] = [], err: string[] = [];
  const own = { handle: "alice", credential: { kind: "token", scopes: ["publish:@alice/ops"], expires_at: EXPIRES } };
  const code = await main(["whoami", ...flags], {
    out: (s: string) => out.push(s), err: (s: string) => err.push(s),
    env: { SUBETHA_TOKEN: "se_test", SUBETHA_URL: "https://x.test" }, readConfig: async () => ({}), writeConfig: async () => {},
    fetch: (async (url: string) => (url.endsWith("/v1/account") ? account : Response.json(own))) as unknown as typeof fetch,
  }, async () => "");
  return { code, out, err: err.join("\n") };
}

describe("subetha whoami", () => {
  it("shows a scoped token its own scopes and expiry", async () => {
    const refused = () => Response.json({ error: "forbidden", message: "admin scope required" }, { status: 403 });
    expect(await whoami(refused())).toMatchObject({ code: 0, out: ["@alice with publish:@alice/ops, expires 2027-01-02T00:00:00.000Z"] });
    expect(JSON.parse((await whoami(refused(), "--json")).out[0]!)).toMatchObject({ credential: { expires_at: EXPIRES } });
  });

  it("still fails when the token itself is refused", async () => {
    const r = await whoami(Response.json({ error: "unauthorized", message: "token expired" }, { status: 401 }));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("unauthorized");
  });
});
