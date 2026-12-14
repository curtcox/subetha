import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error: a build script, not typed
import { buildSdkManifest, sriSha384 } from "../scripts/sri.mjs";

describe("versioned browser SDK manifest and SRI", () => {
  it("computes sha384 SRI hashes matching WebCrypto / OpenSSL format", () => {
    const bytes = new TextEncoder().encode("console.log('subetha');");
    const expected = `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
    expect(sriSha384(bytes)).toBe(expected);
  });

  it("publishes immutable /sdk/vX.Y.Z paths and preserves prior versions", () => {
    const sdk1 = new TextEncoder().encode("/* v0.1.0 */");
    const edge1 = new TextEncoder().encode("/* edge v0.1.0 */");
    const m1 = buildSdkManifest({ version: "0.1.0", sdkBytes: sdk1, edgeBytes: edge1 });
    expect(m1).toEqual({
      latest: "0.1.0",
      versions: {
        "0.1.0": {
          sdk: { path: "/sdk/v0.1.0/sdk.js", integrity: sriSha384(sdk1), bytes: sdk1.byteLength },
          edge: { path: "/sdk/v0.1.0/edge.js", integrity: sriSha384(edge1), bytes: edge1.byteLength },
        },
      },
    });

    const sdk2 = new TextEncoder().encode("/* v0.2.0 */");
    const edge2 = new TextEncoder().encode("/* edge v0.2.0 */");
    const m2 = buildSdkManifest({ version: "0.2.0", sdkBytes: sdk2, edgeBytes: edge2, existing: m1 });
    expect(m2.latest).toBe("0.2.0");
    expect(Object.keys(m2.versions)).toEqual(["0.1.0", "0.2.0"]);
    expect(m2.versions["0.1.0"]).toEqual(m1.versions["0.1.0"]);
    expect(m2.versions["0.2.0"]!.sdk.path).toBe("/sdk/v0.2.0/sdk.js");
  });
});
