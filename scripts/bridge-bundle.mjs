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
//   node scripts/bridge-bundle.mjs verify --bundle <path> (--sha256 <hex> | --integrity <sri> | --manifest <path>)
//   node scripts/bridge-bundle.mjs fetch (--url <https-url> | --hash <cid> [--hashbin-origin https://hashbin.org]) (--sha256 <hex> | --integrity <sri> | --manifest <path>) [--out <file>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, parseArgs } from "./lib/cli.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..");
export const BRIDGE_ENTRY = resolve(REPO_ROOT, "workers/chat-bridge/src/index.ts");
// pnpm links esbuild's binary only into the packages that depend on it (sdk/js), so the repo
// root's node_modules/.bin has it only in some installs; take the first that exists.
const ESBUILD = ["node_modules/.bin/esbuild", "sdk/js/node_modules/.bin/esbuild", "workers/chat-bridge/node_modules/.bin/esbuild"]
  .map((p) => resolve(REPO_ROOT, p))
  .find((p) => existsSync(p)) ?? resolve(REPO_ROOT, "sdk/js/node_modules/.bin/esbuild");

/**
 * @typedef {{ bytes: number, sha256: string, integrity: string }} BundleHashes
 * @typedef {Partial<BundleHashes>} ExpectedHashes what a bundle must match: a hash at least
 */

/** Computes deterministic SHA-256 hex and SRI hashes for raw bundle bytes. @param {Uint8Array} bytes @returns {BundleHashes} */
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
 * @param {Uint8Array} bytes
 * @param {ExpectedHashes} expected
 * @returns {{ ok: true, actual: BundleHashes } | { ok: false, reason: string, actual: BundleHashes }}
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

export const DEFAULT_HASHBIN_ORIGIN = "https://hashbin.org";
export const DEFAULT_MAX_BUNDLE_BYTES = 2 * 1024 * 1024;

/** @param {string} raw */
function assertSafeBundleUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid bundle URL: ${raw}`);
  }
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    throw new Error(`refusing insecure bundle URL (https required): ${raw}`);
  }
  if (u.username || u.password) throw new Error("bundle URL must not contain credentials");
  return u.toString();
}

/**
 * Resolves a bundle URL directly or from a hashbin origin + content hash.
 * @param {{ url?: string, hashbinOrigin?: string, hash?: string }} from
 */
export function resolveBundleUrl({ url, hashbinOrigin = DEFAULT_HASHBIN_ORIGIN, hash }) {
  if (url) return assertSafeBundleUrl(url);
  if (!hash || typeof hash !== "string" || !/^[A-Za-z0-9._-]{8,128}$/.test(hash)) {
    throw new Error("valid --url or --hash (content hash) is required");
  }
  const origin = assertSafeBundleUrl(hashbinOrigin).replace(/\/+$/, "");
  return `${origin}/${encodeURIComponent(hash)}`;
}

/**
 * Fetches a published bridge Worker bundle (e.g. from hashbin by content hash) and verifies its
 * SHA-256 / SRI digest before writing anything to disk. Refuses oversized or tampered responses.
 * Answers the bundle as `content`, or writes it to `outPath` if given.
 * @param {{ url?: string, hashbinOrigin?: string, hash?: string, expected?: ExpectedHashes, maxBytes?: number, outPath?: string, fetchImpl?: import("./lib/cli.mjs").Fetch }} options
 * @returns {Promise<BundleHashes & { verified: true, url: string, content?: Buffer, outPath?: string }>}
 */
export async function fetchAndVerifyBundle({
  url,
  hashbinOrigin = DEFAULT_HASHBIN_ORIGIN,
  hash,
  expected,
  maxBytes = DEFAULT_MAX_BUNDLE_BYTES,
  outPath,
  fetchImpl = globalThis.fetch,
}) {
  const targetUrl = resolveBundleUrl({ url, hashbinOrigin, hash });
  const res = await fetchImpl(targetUrl, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`bundle fetch failed (HTTP ${res.status}) from ${targetUrl}`);
  }
  const declaredLen = res.headers?.get?.("content-length");
  if (declaredLen && Number(declaredLen) > maxBytes) {
    throw new Error(`bundle exceeds max size (${declaredLen} > ${maxBytes} bytes)`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    throw new Error(`bundle exceeds max size (${buf.length} > ${maxBytes} bytes)`);
  }
  const verified = verifyBundleBytes(buf, expected ?? {});
  if (!verified.ok) {
    throw new Error(`bundle verification failed for ${targetUrl}: ${verified.reason}`);
  }
  if (outPath) {
    const abs = resolve(outPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, buf);
    return { verified: true, url: targetUrl, outPath: abs, ...verified.actual };
  }
  return { verified: true, url: targetUrl, content: buf, ...verified.actual };
}

if (isMain(import.meta.url)) {
  const cmd = process.argv[2];
  const flags = parseArgs(process.argv.slice(3));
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
  } else if (cmd === "fetch") {
    const expected = flags.manifest
      ? JSON.parse(readFileSync(resolve(flags.manifest), "utf8"))
      : { sha256: flags.sha256, integrity: flags.integrity };
    fetchAndVerifyBundle({
      url: flags.url,
      hashbinOrigin: flags["hashbin-origin"],
      hash: flags.hash,
      expected,
      outPath: flags.out,
    })
      .then((res) => {
        const { content: _content, ...meta } = res;
        console.log(JSON.stringify(meta, null, 2));
      })
      .catch((err) => {
        console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
  } else {
    console.error("Usage: node scripts/bridge-bundle.mjs <build|verify|fetch> [options]");
    process.exit(2);
  }
}
