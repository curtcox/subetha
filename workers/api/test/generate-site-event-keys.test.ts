// The operator's keyring generator (scripts/generate-site-event-keys.mjs) makes what subetha accepts.
import { describe, expect, it } from "vitest";
import { generateKeyring } from "../scripts/generate-site-event-keys.mjs";
import { siteEventJwks, siteEventSigningReady, signSubethaEvent } from "../src/site-events.ts";

describe("generate-site-event-keys", () => {
  it("makes a keyring subetha accepts, signs with, and publishes without the private part", async () => {
    const keyring = await generateKeyring();
    const env = { SITE_EVENT_KEYS: JSON.stringify(keyring), BASE_URL: "https://subetha.us" };
    expect(siteEventSigningReady(env)).toBe(true);
    const jwks = siteEventJwks(env);
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).toMatchObject({ kid: "subetha-events-1", kty: "EC", crv: "P-256" });
    expect((jwks.keys[0] as { d?: string }).d).toBeUndefined();
    const token = await signSubethaEvent(env, { type: "balance.low", acct: "acct_1", jti: "evt_1", data: { balance_microdollars: 1 } });
    expect(token.split(".")).toHaveLength(3);
  });

  it("makes a different key each time and checks the kid", async () => {
    const [a] = await generateKeyring("subetha-events-2");
    const [b] = await generateKeyring("subetha-events-2");
    expect(a.kid).toBe("subetha-events-2");
    expect(a.jwk.d).not.toBe(b.jwk.d);
    await expect(generateKeyring("bad kid")).rejects.toThrow("kid");
  });
});
