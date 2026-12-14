#!/usr/bin/env node
// Reproducible build and content-hash verifier for workers/chat-bridge (CHAT_BRIDGE_HOSTING_PLAN.md §6.4, ^bridge-phase4-bundle).
//
// Builds workers/chat-bridge/src/index.ts into a deterministic single-file ESM Worker bundle
// (no timestamps, no source-path leakage, externalizing only `cloudflare:workers`) and computes
// its SHA-256 hex digest, SRI integrity hash, and byte length so release bundles can be published
// to hashbin and verified before deploy.
//
// Usage:
//   node scripts/bridge-bundle.mjs build [--out <dir>]
//   node scripts/bridge-bundle.mjs verify --bundle <path> (--sha256 <hex> | --manifest <path>)
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const BRIDGE_ENTRY = resolve(REPO_ROOT, "workers/chat-bridge/src/index.ts");
const ESBUILD = resolve(REPO_ROOT, "node_modules/.bin/esbuild");

/** Computes deterministic SHA-256 hex and SRI hashes for raw bundle bytes. */
export function hashBundleBytes(bytes) {
  const digest = createHash("sha256").update(bytes).digest();
  return {
    bytes: bytes.length,
    sha256: digest.toString("hex"),
    integrity: `sha256-${digest.toString("base64")}`,
  };
}

/**
 * Builds workers/chat-bridge reproducibly into `outDir` (default: workers/chat-bridge/dist)
 * and returns the bundle bytes + manifest metadata.
 */
export function buildBridgeBundle(outDir = resolve(REPO_ROOT, "workers/chat-bridge/dist")) {
  mkdirSync(outDir, { recursive: true });
  const bundlePath = resolve(outDir, "chat-bridge-worker.mjs");
  const manifestPath = resolve(outDir, "manifest.json");
  execFileSync(
    ESBUILD,
    [
      BRIDGE_ENTRY,
      "--bundle",
      "--format=esm",
      "--platform=neutral",
      "--target=es2022",
      "--main-fields=module,main",
      "--conditions=workerd,worker,browser",
      "--external:cloudflare:workers",
      "--minify",
      "--legal-comments=none",
      `--outfile=${bundlePath}`,
    ],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
  );
  const bytes = readFileSync(bundlePath);
  const hashes = hashBundleBytes(bytes);
  const manifest = {
    name: "@subetha/chat-bridge-worker",
    file: "chat-bridge-worker.mjs",
    format: "esm",
    external: ["cloudflare:workers"],
    ...hashes,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { bundlePath, manifestPath, bytes, manifest };
}

/**
 * Verifies a bundle's raw bytes against an expected SHA-256 hex digest (or SRI integrity string).
 * Refuses tampered bytes with a structured failure result.
 */
export function verifyBundleBytes(bytes, expected) {
  const actual = hashBundleBytes(bytes);
  if (expected.sha256 && actual.sha256 !== expected.sha256.toLowerCase()) {
    return { ok: false, reason: `sha256 mismatch: expected ${expected.sha256.toLowerCase()}, got ${actual.sha256}`, actual };
  }
  if (expected.integrity && actual.integrity !== expected.integrity) {
    return { ok: false, reason: `integrity mismatch: expected ${expected.integrity}, got ${actual.integrity}`, actual };
  }
  if (expected.bytes !== undefined && actual.bytes !== expected.bytes) {
    return { ok: false, reason: `size mismatch: expected ${expected.bytes} bytes, got ${actual.bytes}`, actual };
  }
  if (!expected.sha256 && !expected.integrity) {
    return { ok: false, reason: "expected sha256 or integrity hash is required", actual };
  }
  return { ok: true, actual };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  const flags = {};
  for (let i = 3; i < process.argv.length; i++) {
    const k = process.argv[i];
    if (k.startsWith("--")) { flags[k.slice(2)] = process.argv[i + 1]; i++; }
  }
  if (cmd === "build") {
    const out = flags.out ? resolve(flags.out) : undefined;
    const { bundlePath, manifestPath, manifest } = buildBridgeBundle(out);
    console.log(JSON.stringify({ bundlePath, manifestPath, ...manifest }, null, 2));
  } else if (cmd === "verify") {
    const bundlePath = flags.bundle ? resolve(flags.bundle) : resolve(REPO_ROOT, "workers/chat-bridge/dist/chat-bridge-worker.mjs");
    const expected = flags.manifest
      ? JSON.parse(readFileSync(resolve(flags.manifest), "utf8"))
      : { sha256: flags.sha256, integrity: flags.integrity };
    const res = verifyBundleBytes(readFileSync(bundlePath), expected);
    if (!res.ok) {
      console.error(`ERROR: ${res.reason}`);
      process.exit(1);
    }
    console.log(JSON.stringify({ verified: true, ...res.actual }, null, 2));
  } else {
    console.error("Usage: node scripts/bridge-bundle.mjs <build|verify> [options]");
    process.exit(2);
  }
}
