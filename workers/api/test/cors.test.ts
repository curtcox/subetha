// Cross-origin access (app.ts CORS middleware): web pages with publishable tokens, and static web
// apps reaching subetha through the devicebasedauth.org frame, whose requests carry Authorization
// (DBA credential) and DPoP. Fetch's "Access-Control-Allow-Headers: *" never covers Authorization,
// so the allow-list is explicit.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { COVERED_REQUEST_HEADERS } from "@subetha/sdk/protocol";
import { dbaDevice, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const FRAME = "https://devicebasedauth.org";

const preflight = (path: string, method: string, headers: string) =>
  SELF.fetch(`${BASE}${path}`, { method: "OPTIONS", headers: { origin: FRAME, "access-control-request-method": method, "access-control-request-headers": headers } });

const allowed = (r: Response) => new Set((r.headers.get("access-control-allow-headers") ?? "").split(",").map((h) => h.trim().toLowerCase()));

describe("CORS", () => {
  it("preflights list Authorization, DPoP and DBA-Confirmation explicitly, never *", async () => {
    const r = await preflight("/@alice/pages_notes", "POST", "authorization, dpop, dba-confirmation, content-type, idempotency-key, x-dry-run, x-max-cost");
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe(FRAME);
    expect(r.headers.get("access-control-allow-methods")).toContain("DELETE");
    expect(r.headers.get("vary")?.toLowerCase()).toContain("origin");
    const h = allowed(r);
    expect(h.has("*")).toBe(false);
    for (const name of ["authorization", "dpop", "dba-confirmation", "content-type", "idempotency-key", "x-dry-run", "x-max-cost", "last-event-id", "if-none-match"]) expect(h.has(name), name).toBe(true);
  });

  it("allow every header the SDKs send: device signatures and every signed publish header", async () => {
    const h = allowed(await preflight("/", "POST", "x-device-id"));
    for (const name of ["x-device-id", "x-device-time", "x-device-nonce", "x-device-signature", "x-device-signed-headers", ...COVERED_REQUEST_HEADERS]) expect(h.has(name), name).toBe(true);
    // Internal headers stay off the list.
    expect([...h].some((n) => n.startsWith("x-subetha-"))).toBe(false);
  });

  it("answers preflights for control-plane routes the frame reaches", async () => {
    for (const [path, method] of [["/v1/endpoints", "POST"], ["/v1/subscriptions", "POST"], ["/v1/endpoints/ep_x", "DELETE"], ["/v1/ack", "POST"]] as const) {
      const r = await preflight(path, method, "authorization, dpop, content-type");
      expect(r.status, path).toBe(204);
      expect(r.headers.get("access-control-allow-origin"), path).toBe(FRAME);
    }
  });

  it("let cross-origin pages read the cost, message id, retry and DPoP headers, on success and on errors", async () => {
    const a = await bootstrap("corsread", 1);
    const ok = await SELF.fetch(`${BASE}/@corsread/x`, { method: "POST", body: "hi", headers: auth(a.token, { origin: FRAME }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe(FRAME);
    expect(ok.headers.get("vary")?.toLowerCase()).toContain("origin");
    const exposed = (ok.headers.get("access-control-expose-headers") ?? "").split(",").map((s) => s.trim());
    for (const name of ["x-cost-micros", "x-message-id", "retry-after", "dpop-nonce", "www-authenticate"]) expect(exposed, name).toContain(name);

    const refused = await SELF.fetch(`${BASE}/@corsread/x`, { method: "POST", body: "hi", headers: { origin: FRAME, authorization: "Bearer se_aaaaaaaaaaaaaaaa_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe(FRAME);
  });

  it("serve a DBA-signed request from the frame's origin", async () => {
    const a = await bootstrap("corsdba", 1);
    const device = await dbaDevice(await linkDba(a.account_id));
    const url = `${BASE}/@corsdba/pages_x`;
    const r = await SELF.fetch(url, { method: "POST", body: "from a static app", headers: { origin: FRAME, ...(await device.headers("POST", url)) } });
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe(FRAME);
  });
});
