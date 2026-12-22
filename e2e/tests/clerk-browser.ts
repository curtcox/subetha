// A stand-in for clerk-js in the console: window.testClerkSignIn(token) signs in, as a Google or
// GitHub button would.
import type { APIRequestContext, Page } from "@playwright/test";
import { BASE } from "./helpers.ts";

const CLERK = `http://localhost:${Number(process.env.E2E_PORT ?? 8788) + 4}`;
const KEY = `pk_test_${Buffer.from("clerk.e2e$").toString("base64")}`;
/** A session for one Clerk user: the same `sub` on two devices is one person. */
export const clerkToken = async (request: APIRequestContext, sub: string) => {
  const r = await request.post(`${CLERK}/test/session`, { data: { sub, azp: BASE, jti: crypto.randomUUID() } });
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
    const session = () => current() ? { id: "sess_test", getToken: async () => current() } : null;
    w.Clerk = {
      session: session(),
      load: async () => { if (failure === "load") throw new Error("provider unavailable"); },
      addListener: (fn: typeof listener) => { listener = fn; },
      mountSignIn: (node: HTMLElement) => { node.textContent = "Clerk sign-in"; },
      get client() { return { signedInSessions: current() ? [{ id: "sess_test" }] : [] }; },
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
