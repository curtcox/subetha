// A stand-in for clerk-js in the console: window.testClerkSignIn(token) signs in, as a Google or
// GitHub button would.
import type { APIRequestContext, Page } from "@playwright/test";
import { BASE } from "./helpers.ts";

const CLERK = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 4}`;
const KEY = `pk_test_${Buffer.from("clerk.e2e$").toString("base64")}`;
/** A session for one Clerk user: the same `sub` on two devices is one person. */
export const clerkToken = async (request: APIRequestContext, sub: string, claims: Record<string, unknown> = {}) => {
  const r = await request.post(`${CLERK}/test/session`, { data: { sub, azp: BASE, jti: crypto.randomUUID(), sid: `sess_${crypto.randomUUID()}`, ...claims } });
  return ((await r.json()) as { token: string }).token;
};

/** Gives the page a Clerk that is signed in with the token, or signed out. */
export async function clerkBrowser(page: Page, token: string | null, failure?: "script" | "load") {
  await page.route("**/v1/config", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), clerk_publishable_key: KEY, clerk_signup_mode: "restricted" } });
  });
  await page.route("https://clerk.e2e/**", async (route) => {
    if (failure === "script") return route.abort();
    await route.fulfill({ contentType: "text/javascript", body: "/* Clerk browser API supplied by the test fixture */" });
  });
  await page.addInitScript(({ token, failure }) => {
    const w = window as any;
    let listener: (value: any) => void;
    const current = () => sessionStorage.getItem("test.clerk.token");
    if (sessionStorage.getItem("test.clerk.initialized") !== "1") {
      sessionStorage.setItem("test.clerk.initialized", "1");
      if (token) sessionStorage.setItem("test.clerk.token", token);
    }
    // A test's deliberately bad token has no subject to read.
    const subject = (t: string) => { try { return JSON.parse(atob(t.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).sub as string; } catch { return "user_unknown"; } };
    // Another person's session has another id, as Clerk's do.
    const session = () => { const t = current(); return t ? { id: `sess_${subject(t)}`, getToken: async () => current() } : null; };
    // Its id is the session's subject; "user_github…" signed in with GitHub, any other with Google.
    const user = () => {
      const t = current();
      if (!t) return null;
      const id = subject(t);
      return { id, primaryEmailAddress: { emailAddress: `${id}@example.com` }, externalAccounts: [{ provider: id.startsWith("user_github") ? "github" : "google" }] };
    };
    w.Clerk = {
      session: session(),
      get user() { return user(); },
      openSignIn: () => { w.testClerkSignInOpened = true; },
      load: async () => { if (failure === "load") throw new Error("provider unavailable"); },
      addListener: (fn: typeof listener) => { listener = fn; },
      mountSignIn: (node: HTMLElement) => { node.textContent = "Clerk sign-in"; },
      get client() { return { signedInSessions: current() ? [session()] : [] }; },
      // Like clerk-js: it reports the session gone, and only then asks its server to end it. A reload
      // in between cancels the request. A network error is swallowed, with the session still there.
      signOut: async (after?: () => unknown) => {
        w.Clerk.session = undefined;
        listener({ session: undefined });
        await new Promise((r) => setTimeout(r, 300));
        if (sessionStorage.getItem("test.clerk.offline") !== "1") sessionStorage.removeItem("test.clerk.token");
        w.Clerk.session = null;
        await after?.();
      },
    };
    w.testClerkSignIn = (value: string) => {
      sessionStorage.setItem("test.clerk.token", value);
      w.Clerk.session = session();
      listener({ session: w.Clerk.session });
    };
  }, { token, failure });
}
