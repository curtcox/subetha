// Where the route is in the address: the path, or (built with VITE_ROUTES_IN_FRAGMENT=1) the fragment.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ID = "01JD5Z0000000000000000000A";

/** The module as built with or without routes in the fragment, on a page at `href`. */
async function addressAt(href: string, inFragment: boolean) {
  const pushed: [string, string][] = [];
  const go = (how: string) => (_: unknown, __: string, url: string) => {
    pushed.push([how, url]);
    vi.stubGlobal("location", new URL(url, location.href));
  };
  vi.stubGlobal("location", new URL(href));
  vi.stubGlobal("history", { pushState: go("push"), replaceState: go("replace") });
  vi.stubEnv("VITE_ROUTES_IN_FRAGMENT", inFragment ? "1" : "");
  return { ...(await import("../src/address.ts")), pushed };
}

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("the route in the path", () => {
  it("reads and writes the path, and leaves links alone", async () => {
    const a = await addressAt("https://x.test/chat/@acme?search=deploy", false);
    expect(a.currentRoute()).toMatchObject({ view: "workspace", ws: "acme", search: { q: "deploy" } });
    a.setPath("/chat/@acme/general", false);
    a.setPath("/chat/@acme/general", false); // where it is already
    a.setPath("/chat/@acme/random", true);
    expect(a.pushed).toEqual([["push", "/chat/@acme/general"], ["replace", "/chat/@acme/random"]]);
    expect(a.linkTo(`/chat/@acme/general/${ID}`)).toBe(`https://x.test/chat/@acme/general/${ID}`);
    expect(a.plainLink("#/chat/@acme/general")).toBe("#/chat/@acme/general");
  });
});

describe("the route in the fragment", () => {
  const page = "https://pages.test/site/demo/";
  it("reads and writes the fragment", async () => {
    const a = await addressAt(`${page}#/chat/@acme/general/${ID}?reply=${ID}`, true);
    expect(a.currentRoute()).toEqual({ view: "room", ws: "acme", room: { channel: "general" }, id: ID, reply: ID });
    a.setPath("/chat/@acme/random", false);
    expect(a.pushed).toEqual([["push", "#/chat/@acme/random"]]);
    expect(location.href).toBe(`${page}#/chat/@acme/random`);
    expect(a.linkTo("/chat/@acme/general")).toBe(`${page}#/chat/@acme/general`);
  });

  it("starts at home when the fragment names no route", async () => {
    for (const hash of ["", "#", "#main", "#//evil.test/"]) expect((await addressAt(page + hash, true)).currentRoute()).toEqual({ view: "home" });
  });

  it("recognizes links into the app, and no others", async () => {
    const a = await addressAt(`${page}#/chat/`, true);
    for (const href of ["#/chat/@acme/general", `${page}#/chat/@acme/general`]) expect(a.plainLink(href)).toBe("https://pages.test/chat/@acme/general");
    for (const href of ["#main", "https://evil.test/#/chat/@acme/general", "https://pages.test/other/", "/chat/@acme/general"]) expect(a.plainLink(href)).toBe(href);
  });
});
