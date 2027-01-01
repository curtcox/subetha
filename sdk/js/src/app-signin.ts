// Signing in to an app on SubEtha through the relay's console, for an app that runs in a browser
// (docs/tokens.md "Apps"). The app gets a limited session of its own and never sees the sign-in itself.
import { SubEtha } from "./client.ts";
import type { AppSession } from "./client-control.ts";
import { base64urlEncode, utf8 } from "./protocol/index.ts";

const PENDING = "subetha.appSignin";
interface Pending { state: string; verifier: string; back: string }
/** The parts of `window` this needs, so the SDK type-checks outside the DOM. */
export interface SigninWindow {
  location: { href: string; pathname: string; search: string; hash: string; assign(url: string): void };
  history: { replaceState(data: unknown, unused: string, url: string): void };
  sessionStorage: { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
}
const page = () => globalThis as unknown as SigninWindow;
const random = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

/** A random verifier, and the challenge that stands for it until the session is asked for. */
export async function appSigninKeys(): Promise<{ verifier: string; challenge: string }> {
  const verifier = random();
  return { verifier, challenge: base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier) as BufferSource))) };
}

/** Opens the console at `relay` to sign in to `app`, an id in the relay's configuration. It comes back to the app. */
export async function startAppSignin({ relay, app, win = page() }: { relay: string; app: string; win?: SigninWindow }): Promise<void> {
  const { verifier, challenge } = await appSigninKeys(), state = random();
  win.sessionStorage.setItem(PENDING, JSON.stringify({ state, verifier, back: win.location.pathname + win.location.search } satisfies Pending));
  win.location.assign(`${relay}/console/#${new URLSearchParams({ app, state, challenge })}`);
}

/**
 * Call when the app starts. When the console has just sent someone here, answers the new session and the
 * page they set out from, and takes the code out of the address; otherwise null. Throws when the sign-in
 * isn't one this tab began, or has run out.
 */
export async function finishAppSignin({ relay, win = page() }: { relay: string; win?: SigninWindow }): Promise<{ session: AppSession & { token: string }; back: string } | null> {
  const hash = new URLSearchParams(win.location.hash.slice(1));
  if (hash.get("session") !== "1") return null;
  win.history.replaceState(null, "", win.location.pathname + win.location.search);
  const pending = JSON.parse(win.sessionStorage.getItem(PENDING) ?? "null") as Pending | null;
  const code = hash.get("code");
  if (!pending || !code || hash.get("state") !== pending.state) throw new Error("That sign-in didn't start in this tab. Sign in again.");
  win.sessionStorage.removeItem(PENDING);
  return { session: await new SubEtha({ baseUrl: relay }).createAppSession(code, pending.verifier), back: pending.back };
}

/** The console's address for ending a session of an app, and the sign-in it came from, in this browser too. */
export const appSignoutUrl = (relay: string, app: string, sessionId: string) => `${relay}/console/#${new URLSearchParams({ signout: sessionId, app })}`;
