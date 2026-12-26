// Subresource Integrity (SRI) and versioned browser SDK manifest helper (PRINCIPLES.md §8.3.2).
import { createHash } from "node:crypto";

/**
 * @typedef {{ path: string, integrity: string, bytes: number }} SdkFile
 * @typedef {{ sdk: SdkFile, edge: SdkFile, reports?: SdkFile }} SdkVersion
 */

/** Computes a `sha384-<base64>` Subresource Integrity string for `bytes`. @param {Uint8Array} bytes */
export function sriSha384(bytes) {
  return `sha384-${createHash("sha384").update(bytes).digest("base64")}`;
}

/**
 * Updates (or creates) the browser SDK manifest at `/sdk/manifest.json` with immutable
 * `/sdk/v<version>/{sdk,edge,reports}.js` entries and their SHA-384 integrity hashes.
 * @param {{ version: string, sdkBytes: Uint8Array, edgeBytes: Uint8Array, reportsBytes?: Uint8Array | null, existing?: { versions?: Record<string, SdkVersion> } | null }} build
 * @returns {{ latest: string, versions: Record<string, SdkVersion> }}
 */
export function buildSdkManifest({ version, sdkBytes, edgeBytes, reportsBytes = null, existing = null }) {
  const prev = existing && typeof existing === "object" && existing.versions && typeof existing.versions === "object" ? existing.versions : {};
  return {
    latest: version,
    versions: {
      ...prev,
      [version]: {
        sdk: { path: `/sdk/v${version}/sdk.js`, integrity: sriSha384(sdkBytes), bytes: sdkBytes.byteLength },
        edge: { path: `/sdk/v${version}/edge.js`, integrity: sriSha384(edgeBytes), bytes: edgeBytes.byteLength },
        ...(reportsBytes ? { reports: { path: `/sdk/v${version}/reports.js`, integrity: sriSha384(reportsBytes), bytes: reportsBytes.byteLength } } : {}),
      },
    },
  };
}
