import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isAssetRequest, isChatPage, isDocsIndexPath, isImmutableSdkPath } from "../src/site-paths.ts";
import { BASE } from "./helpers.ts";

// The anonymous limiter is 60 requests a minute per IP (wrangler.jsonc). Each test uses its own
// cf-connecting-ip so the counters don't leak into other tests.
const from = (ip: string) => ({ "cf-connecting-ip": ip });

describe("rate limits", () => {
  it("does not count static assets against the anonymous limit", async () => {
    // A few console page loads in a minute (the e2e suite found this: a module 429'd and the console never started).
    for (let i = 0; i < 70; i++) {
      const path = ["/console/", "/console/console.js", "/style.css", "/"][i % 4]!;
      const r = await SELF.fetch(`${BASE}${path}`, { headers: from("203.0.113.10") });
      expect(r.status, `${path} #${i}`).not.toBe(429);
      await r.body?.cancel();
    }
  });

  it("still limits anonymous API calls and subscriptions", async () => {
    // The limiter counts in fixed one-minute windows, so 70 requests that straddle a window
    // boundary can stay under 60 in each. 130 puts more than 60 in one window whatever the split.
    const statuses: number[] = [];
    for (let i = 0; i < 130; i++) {
      const r = await SELF.fetch(`${BASE}/v1/prices`, { headers: from("203.0.113.11") });
      statuses.push(r.status);
      await r.body?.cancel();
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });

  it("classifies asset requests", () => {
    expect(isAssetRequest("GET", "/console/console.js")).toBe(true);
    expect(isAssetRequest("GET", "/docs/publishing.html")).toBe(true);
    expect(isAssetRequest("GET", "/")).toBe(true);
    expect(isAssetRequest("POST", "/")).toBe(false);
    expect(isAssetRequest("GET", "/v1/prices")).toBe(false);
    expect(isAssetRequest("GET", "/file/abc/x.jpg")).toBe(false);
    expect(isAssetRequest("GET", "/mcp")).toBe(false);
    expect(isAssetRequest("GET", "/.well-known/oauth-protected-resource")).toBe(false);
    expect(isAssetRequest("GET", "/@alice/doorbell/json")).toBe(false);
    expect(isAssetRequest("GET", "/t_abcdefghijklmnopqrstuvwxyz/sse")).toBe(false);
    expect(isAssetRequest("GET", "/@alice/doorbell")).toBe(false); // redirects to the console
    expect(isAssetRequest("GET", "/%E0%A4%A")).toBe(false);
    // SubEtha Chat's permalinks are pages, not topics.
    expect(isAssetRequest("GET", "/chat/@acme/general/01JD5Z0000000000000000000A")).toBe(true);
    // Immutable versioned browser SDK bundles and their manifest are static assets, never topics.
    expect(isAssetRequest("GET", "/sdk/v0.1.0/sdk.js")).toBe(true);
    expect(isAssetRequest("GET", "/sdk/v0.1.0/edge.js")).toBe(true);
    expect(isAssetRequest("GET", "/sdk/manifest.json")).toBe(true);
  });

  it("recognizes immutable versioned browser SDK paths", () => {
    expect(isImmutableSdkPath("/sdk/v0.1.0/sdk.js")).toBe(true);
    expect(isImmutableSdkPath("/sdk/v1.2.3-rc.1/edge.js")).toBe(true);
    expect(isImmutableSdkPath("/sdk/v0.1.0/reports.js")).toBe(true);
    expect(isImmutableSdkPath("/sdk.js")).toBe(false);
    expect(isImmutableSdkPath("/sdk/reports.js")).toBe(false);
    expect(isImmutableSdkPath("/sdk/manifest.json")).toBe(false);
    expect(isImmutableSdkPath("/sdk/v0.1.0/other.js")).toBe(false);
  });

  it("recognizes the docs manifest and search index, served to the other docs sites", () => {
    for (const p of ["/docs/manifest.json", "/docs/manifest-operation-1.json", "/docs/search-index.json", "/docs/search-index-3.json"]) {
      expect(isDocsIndexPath(p)).toBe(true);
      expect(isAssetRequest("GET", p)).toBe(true);
    }
    for (const p of ["/docs/index.html", "/docs/manifest.json.bak", "/sdk/manifest.json", "/docs/api/manifest.json"]) expect(isDocsIndexPath(p)).toBe(false);
  });

  it("serves SubEtha Chat routes from its index page", () => {
    for (const p of ["/chat", "/chat/", "/chat/@acme", "/chat/@acme/general", "/chat/@acme/general/01JD5Z0000000000000000000A", "/chat/@acme/~abcdefghijklmnopqrstuvwxyz"]) expect(isChatPage(p)).toBe(true);
    for (const p of ["/chat/assets/index-abc.js", "/chat/index.html", "/chat/favicon.svg", "/console/", "/@acme/c_general"]) expect(isChatPage(p)).toBe(false);
  });
});
