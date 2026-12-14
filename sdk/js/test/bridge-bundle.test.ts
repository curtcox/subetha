import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { buildBridgeBundle, fetchAndVerifyBundle, hashBundleBytes, resolveBundleUrl, verifyBundleBytes } from "../../../scripts/bridge-bundle.mjs";

describe("reproducible chat bridge Worker bundle (^bridge-phase4-bundle)", () => {
  it("produces byte-for-byte identical bundles across builds and rejects tampering", () => {
    const dirA = mkdtempSync(join(tmpdir(), "subetha-bridge-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "subetha-bridge-b-"));
    try {
      const a = buildBridgeBundle(dirA);
      const b = buildBridgeBundle(dirB);
      expect(a.manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(a.manifest.sha256).toBe(b.manifest.sha256);
      expect(a.manifest.integrity).toBe(b.manifest.integrity);
      expect(Buffer.compare(a.bytes, b.bytes)).toBe(0);

      // Bundle contains no Node built-ins (runs in workerd without nodejs_compat).
      const src = a.bytes.toString("utf8");
      expect(src).toContain("cloudflare:workers");
      expect(src).not.toMatch(/from\s*["']node:/);

      // Verifier accepts authentic bytes and refuses tampered bytes.
      expect(verifyBundleBytes(a.bytes, a.manifest).ok).toBe(true);
      const tampered = Buffer.from(a.bytes);
      tampered[0] = (tampered[0] ?? 0) ^ 0xff;
      const bad = verifyBundleBytes(tampered, a.manifest);
      expect(bad.ok).toBe(false);
      expect(bad.reason).toContain("sha256 mismatch");
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("fetches and verifies bundles by hashbin hash and refuses tampered, insecure, or oversized responses (^bridge-provenance-fetch)", async () => {
    expect(resolveBundleUrl({ hash: "256t_abcdef123456" })).toBe("https://hashbin.org/256t_abcdef123456");
    expect(resolveBundleUrl({ hash: "256t_abcdef123456", hashbinOrigin: "http://127.0.0.1:8789/" })).toBe("http://127.0.0.1:8789/256t_abcdef123456");
    expect(() => resolveBundleUrl({ url: "http://hashbin.org/x" })).toThrow(/https required/);
    expect(() => resolveBundleUrl({ url: "https://user:pass@hashbin.org/x" })).toThrow(/credentials/);
    expect(() => resolveBundleUrl({ hash: "../escape" })).toThrow(/valid --url or --hash/);

    const payload = Buffer.from("export default { fetch() { return new Response('ok'); } };\n", "utf8");
    const manifest = hashBundleBytes(payload);
    const dir = mkdtempSync(join(tmpdir(), "subetha-bridge-fetch-"));
    try {
      const okOut = join(dir, "verified.mjs");
      let seenUrl = "";
      const ok = await fetchAndVerifyBundle({
        hash: "256t_testbundle01",
        expected: manifest,
        outPath: okOut,
        fetchImpl: async (u: string) => {
          seenUrl = u;
          return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
        },
      });
      expect(seenUrl).toBe("https://hashbin.org/256t_testbundle01");
      expect(ok).toMatchObject({ verified: true, sha256: manifest.sha256, integrity: manifest.integrity, bytes: payload.length, outPath: okOut });
      expect(Buffer.compare(readFileSync(okOut), payload)).toBe(0);

      // Tampered payload must fail and never touch disk.
      const badOut = join(dir, "tampered.mjs");
      const tampered = Buffer.from(payload);
      tampered[0] = (tampered[0] ?? 0) ^ 0xff;
      await expect(fetchAndVerifyBundle({
        hash: "256t_testbundle01",
        expected: manifest,
        outPath: badOut,
        fetchImpl: async () => new Response(tampered, { status: 200 }),
      })).rejects.toThrow(/verification failed.*sha256 mismatch/);
      expect(existsSync(badOut)).toBe(false);

      // Oversized response is refused.
      await expect(fetchAndVerifyBundle({
        hash: "256t_testbundle01",
        expected: manifest,
        maxBytes: 10,
        fetchImpl: async () => new Response(payload, { status: 200 }),
      })).rejects.toThrow(/exceeds max size/);

      // HTTP error is refused.
      await expect(fetchAndVerifyBundle({
        hash: "256t_testbundle01",
        expected: manifest,
        fetchImpl: async () => new Response("missing", { status: 404 }),
      })).rejects.toThrow(/HTTP 404/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
