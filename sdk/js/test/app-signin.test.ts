// An app's part of signing in through the console (src/app-signin.ts).
import { afterEach, expect, it, vi } from "vitest";
import { appSigninKeys, appSignoutUrl, finishAppSignin, startAppSignin, type SigninWindow } from "../src/index.ts";
import { base64urlEncode, utf8 } from "../src/protocol/index.ts";

const RELAY = "https://relay.example";
afterEach(() => vi.unstubAllGlobals());

/** A tab at an address of the app's. */
function tab(href: string) {
  const kept = new Map<string, string>(), seen: string[] = [];
  const at = (url: string) => { const u = new URL(url, href); Object.assign(win.location, { href: u.href, pathname: u.pathname, search: u.search, hash: u.hash }); };
  const win: SigninWindow = {
    location: { href, pathname: "", search: "", hash: "", assign: (url) => { seen.push(url); } },
    history: { replaceState: (_d, _u, url) => at(url) },
    sessionStorage: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) },
  };
  at(href);
  return { win, seen, at };
}
const calls = () => {
  const bodies: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => { bodies.push(JSON.parse(String(init.body))); return Response.json({ id: "s1", token: "se_s1_x" }, { status: 201 }); });
  return bodies;
};

it("goes to the console with a challenge, and swaps the code for a session with the verifier", async () => {
  const bodies = calls(), { win, seen, at } = tab("https://app.example/room/1?x=2");
  await startAppSignin({ relay: RELAY, app: "demo", win });
  const url = new URL(seen[0]!), asked = new URLSearchParams(url.hash.slice(1));
  expect(url.origin + url.pathname).toBe(`${RELAY}/console/`);
  expect(asked.get("app")).toBe("demo");

  at(`https://app.example/#session=1&code=the-code&state=${asked.get("state")}`);
  const done = await finishAppSignin({ relay: RELAY, win });
  expect(done).toMatchObject({ back: "/room/1?x=2", session: { token: "se_s1_x" } });
  expect(win.location.hash).toBe("");
  const { code, verifier } = bodies[0] as { code: string; verifier: string };
  expect(code).toBe("the-code");
  expect(base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier) as BufferSource)))).toBe(asked.get("challenge"));
  // The same link again is nobody's sign-in.
  at(`https://app.example/#session=1&code=the-code&state=${asked.get("state")}`);
  await expect(finishAppSignin({ relay: RELAY, win })).rejects.toThrow("didn't start in this tab");
});

it("refuses someone else's code without asking the relay, and leaves other fragments alone", async () => {
  const bodies = calls(), { win, at } = tab("https://app.example/#section");
  expect(await finishAppSignin({ relay: RELAY, win })).toBeNull();
  expect(win.location.hash).toBe("#section");
  await startAppSignin({ relay: RELAY, app: "demo", win });
  at("https://app.example/#session=1&code=theirs&state=theirs");
  await expect(finishAppSignin({ relay: RELAY, win })).rejects.toThrow("didn't start in this tab");
  expect(win.location.hash).toBe("");
  expect(bodies).toEqual([]);
});

it("makes a new verifier each time, and names the session to sign out of", async () => {
  expect((await appSigninKeys()).verifier).not.toBe((await appSigninKeys()).verifier);
  expect(appSignoutUrl(RELAY, "demo", "s1")).toBe(`${RELAY}/console/#signout=s1&app=demo`);
});
