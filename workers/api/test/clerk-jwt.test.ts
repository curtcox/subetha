import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { verifyClerkJwt } from "../src/clerk.ts";
import type { Env } from "../src/types.ts";
import { clerkJwt } from "./helpers.ts";

const E = env as unknown as Env;
afterEach(() => vi.restoreAllMocks());

describe("Clerk session verification", () => {
  it("requires the configured issuer, a subject and numeric lifetimes", async () => {
    const jwt = await clerkJwt("user_valid");
    expect(await verifyClerkJwt(jwt, E)).toMatchObject({ sub: "user_valid" });
    expect(await verifyClerkJwt(jwt, { ...E, CLERK_ISSUER: undefined })).toBeNull();
    expect(await verifyClerkJwt(await clerkJwt("user_valid", { iss: "https://another.clerk.test" }), E)).toBeNull();
    for (const claims of [{ sub: null }, { sub: "" }, { exp: "tomorrow" }, { exp: null }, { nbf: "yesterday" }, { nbf: Math.floor(Date.now() / 1000) + 1000 }]) {
      expect(await verifyClerkJwt(await clerkJwt("user_valid", { claims }), E)).toBeNull();
    }
  });

  it("checks the authorized browser origin", async () => {
    const config = { ...E, CLERK_AUTHORIZED_PARTIES: "https://subetha.us" };
    expect(await verifyClerkJwt(await clerkJwt("user_origin", { claims: { azp: "https://subetha.us" } }), config)).not.toBeNull();
    expect(await verifyClerkJwt(await clerkJwt("user_origin", { claims: { azp: "https://other.example" } }), config)).toBeNull();
  });

  it("derives the JWKS endpoint from the issuer and ignores inline keys outside local", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(E.CLERK_JWKS, { headers: { "content-type": "application/json" } }));
    const jwt = await clerkJwt("user_jwks");
    expect(await verifyClerkJwt(jwt, { ...E, ENVIRONMENT: "production", CLERK_JWKS_URL: undefined })).not.toBeNull();
    expect(fetcher).toHaveBeenCalledWith("https://clerk.test/.well-known/jwks.json");
  });
});
