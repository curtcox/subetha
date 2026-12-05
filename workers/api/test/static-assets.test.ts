// The site (apps/site/public) is served by the Worker's ASSETS binding through the catch-all
// route in app.ts (run_worker_first). HEAD has to work as GET does: link checkers, uptime
// monitors and crawlers send it, and every static page used to answer HEAD with a JSON 404.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BASE } from "./helpers.ts";

describe("static pages", () => {
  for (const path of ["/", "/console/"]) {
    it(`answers HEAD ${path} like GET, without a body`, async () => {
      const get = await SELF.fetch(`${BASE}${path}`);
      expect(get.status).toBe(200);
      expect(get.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await get.text()).toContain("<html");

      const head = await SELF.fetch(`${BASE}${path}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      expect(await head.text()).toBe("");
    });
  }

  it("still answers 404 for paths that aren't there", async () => {
    for (const method of ["GET", "HEAD"]) expect((await SELF.fetch(`${BASE}/no/such/page.html`, { method })).status).toBe(404);
  });

  it("refuses other methods on a page", async () => {
    expect((await SELF.fetch(`${BASE}/console/`, { method: "DELETE" })).status).toBe(404);
  });
});
