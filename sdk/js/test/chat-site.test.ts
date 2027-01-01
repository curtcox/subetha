import { describe, expect, it } from "vitest";
import { chatSiteDue, chatSiteSmoke } from "../../../scripts/chat-site.mjs";

const site = "https://chat.example", relay = "https://relay.example", commit = "a".repeat(40), other = "b".repeat(40);
const policy = `default-src 'none'; connect-src ${relay} wss://relay.example; frame-ancestors 'none'`;
type Answers = Record<string, () => Response>;
const at = (url: string) => () => Object.defineProperty(new Response("app"), "url", { value: url });

/** A chat site and its relay, with some answers replaced. */
function web(over: Answers = {}) {
  const answers: Answers = {
    [`${site}/version.json`]: () => Response.json({ commit, relay }),
    [`${site}/`]: at(`${site}/chat/`),
    [`${site}/chat/@someone/general`]: () => new Response('<div id="root"></div><script type="module" crossorigin src="/chat/assets/index-1.js"></script>', { headers: { "content-security-policy": policy } }),
    [`${site}/chat/assets/index-1.js`]: () => new Response(`const relay="${relay}"`, { headers: { "content-type": "text/javascript" } }),
    [`${relay}/v1/app-sessions`]: () => new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "Authorization, DPoP" } }),
    [`${relay}/v1/config`]: () => Response.json({ apps: [{ id: "chat", url: `${relay}/chat/` }, { id: "chat-site", url: `${site}/chat/` }] }),
    ...over,
  };
  return async (url: string) => answers[url]?.() ?? new Response("?", { status: 404 });
}
const smoke = (over: Answers = {}, o: { commit?: string } = { commit }) => chatSiteSmoke({ site, relay, fetchImpl: web(over), sleep: async () => {}, timeoutMs: 0, ...o });

describe("scripts/chat-site.mjs", () => {
  it("deploys when a file chat is built from changed, or when it can't tell", async () => {
    expect(await chatSiteDue(site, { fetchImpl: web(), changed: () => [] })).toEqual([]);
    expect(await chatSiteDue(site, { fetchImpl: web(), changed: (since, paths) => (since === commit ? paths.filter((p) => p === "sdk/js") : []) })).toEqual(["sdk/js"]);
    expect((await chatSiteDue(site, { fetchImpl: web(), changed: () => { throw new Error("no such commit"); } }))[0]).toContain("no such commit");
    // Before the first deploy there is no site, and a site without the file answers with the app's page.
    const unknown = [async () => { throw new Error("no such host"); }, ...[() => new Response("<!doctype html>"), () => Response.json({ commit: null })].map((answer) => web({ [`${site}/version.json`]: answer }))];
    for (const fetchImpl of unknown) expect((await chatSiteDue(site, { fetchImpl, changed: () => [] }))[0]).toMatch(/^what is live could not be compared/);
  });

  it("passes a site that works with its relay, whichever commit it serves when none is named", async () => {
    await smoke();
    await smoke({ [`${site}/version.json`]: () => Response.json({ commit: other }) }, {});
  });

  it("follows the relay's old address, if it leads on", async () => {
    const old = `${relay}/chat/@someone/general?reply=1`, to = (location: string) => ({ [old]: () => new Response(null, { status: 302, headers: { location } }) });
    await smoke(to(`${site}/chat/@someone/general?reply=1`));
    await expect(smoke(to("https://elsewhere.example/chat/"))).rejects.toThrow("leads to https://elsewhere.example");
  });

  it("fails on what would stop people from using chat there", async () => {
    const script = (body: string, type: string) => ({ [`${site}/chat/assets/index-1.js`]: () => new Response(body, { headers: { "content-type": type } }) });
    for (const [over, why] of [
      [{ [`${site}/version.json`]: () => Response.json({ commit: other }) }, `last: ${other}`],
      [{ [`${site}/`]: at(`${site}/`) }, "doesn't lead to /chat/"],
      [{ [`${site}/chat/@someone/general`]: () => new Response('<div id="root"></div>') }, "policy is wrong: none"],
      [script("<!doctype html>", "text/html"), "script doesn't load"],
      [script("x", "text/javascript"), "wasn't built for"],
      [{ [`${relay}/v1/app-sessions`]: () => new Response(null, { status: 403 }) }, "refuses calls"],
      [{ [`${relay}/v1/config`]: () => Response.json({ apps: [{ url: `${relay}/chat/` }] }) }, "CHAT_ORIGIN"],
    ] as [Answers, string][]) await expect(smoke(over), why).rejects.toThrow(why);
  });
});
