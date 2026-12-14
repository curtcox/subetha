import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { authenticate, requireAdmin } from "../src/auth.ts";
import { app } from "../src/app.ts";
import { getSignInProvider, registerSignInProvider, signInProviders, type SignInProvider } from "../src/signin-provider.ts";
import type { Env } from "../src/types.ts";
import { bootstrap } from "./helpers.ts";

const E = env as unknown as Env;

describe("sign-in provider adapter (PRINCIPLES.md §3.3.2)", () => {
  afterEach(() => {
    signInProviders.delete("stub-oidc");
  });

  it("registers Clerk as the default sign-in provider", () => {
    const p = getSignInProvider({});
    expect(p.name).toBe("clerk");
    expect(p.isOrgAdminRole("org:admin")).toBe(true);
    expect(p.isOrgAdminRole("org:member")).toBe(false);
    expect(() => getSignInProvider({ SIGNIN_PROVIDER: "missing" })).toThrow(/not registered/);
  });

  it("supports plugging in an alternate provider for sessions, org roles, linking and webhooks", async () => {
    const stub: SignInProvider = {
      name: "stub-oidc",
      isConfigured: () => true,
      async verifySession(token) {
        if (token === "eyJstub.user") return { subject: "oidc_user_1", email: "u@example.test" };
        if (token === "eyJstub.org.admin") return { subject: "oidc_user_2", orgId: "oidc_org_1", orgRole: "owner" };
        if (token === "eyJstub.org.member") return { subject: "oidc_user_2", orgId: "oidc_org_1", orgRole: "viewer" };
        return null;
      },
      isOrgAdminRole: (role) => role === "owner",
      async parseWebhook(req) {
        const body = await req.json() as { id: string; kind: "email_updated" | "deleted"; subject: string; email?: string };
        return body.kind === "email_updated"
          ? { kind: "email_updated", eventId: body.id, subject: body.subject, email: body.email! }
          : { kind: "deleted", eventId: body.id, subject: body.subject, rawType: "oidc.deleted" };
      },
    };
    registerSignInProvider(stub);
    const customEnv: Env = { ...E, SIGNIN_PROVIDER: "stub-oidc" };

    // Link a bootstrapped account to the custom provider's subject via POST /v1/clerk/link.
    const acct = await bootstrap("oidcuser1");
    const linkRes = await app.fetch(
      new Request("https://api.test/v1/clerk/link", {
        method: "POST",
        headers: { authorization: `Bearer ${acct.token}`, "content-type": "application/json" },
        body: JSON.stringify({ clerk_session_token: "eyJstub.user" }),
      }),
      customEnv,
    );
    expect(linkRes.status).toBe(200);
    expect(await linkRes.json()).toEqual({ linked: true, clerk_id: "oidc_user_1" });

    // Authenticate with the custom provider's session token.
    const p = await authenticate(new Request("https://api.test/v1/account", { headers: { authorization: "Bearer eyJstub.user" } }), customEnv);
    expect(p).toMatchObject({ kind: "user", accountId: acct.account_id, clerkId: "oidc_user_1" });

    // Custom org admin role check flows through requireAdmin without referencing Clerk roles.
    const orgAcct = await bootstrap("oidcorg1");
    await E.DB.prepare("UPDATE accounts SET clerk_id = ? WHERE id = ?").bind("oidc_org_1", orgAcct.account_id).run();
    const adminP = await authenticate(new Request("https://api.test/v1/account", { headers: { authorization: "Bearer eyJstub.org.admin" } }), customEnv);
    expect(requireAdmin(adminP)).toBe(orgAcct.account_id);
    const memberP = await authenticate(new Request("https://api.test/v1/account", { headers: { authorization: "Bearer eyJstub.org.member" } }), customEnv);
    expect(() => requireAdmin(memberP)).toThrow(/admin role/);

    // Lifecycle webhook runs through the custom provider's parseWebhook().
    const hookRes = await app.fetch(
      new Request("https://api.test/v1/hooks/clerk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "evt_stub_1", kind: "email_updated", subject: "oidc_user_1", email: "new@example.test" }),
      }),
      customEnv,
    );
    expect(hookRes.status).toBe(200);
    const row = await E.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(acct.account_id).first<{ email: string }>();
    expect(row?.email).toBe("new@example.test");
  });
});
