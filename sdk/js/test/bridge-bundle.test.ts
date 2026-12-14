import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { buildBridgeBundle, verifyBundleBytes } from "../../../scripts/bridge-bundle.mjs";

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
});
