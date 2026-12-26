#!/usr/bin/env node
// Standalone local development launcher for SubEtha (PRINCIPLES.md §3.3.3, ^local-mode).
// Runs the relay locally with no Cloudflare login, no third-party accounts, and no separate
// tally checkout: applies local D1 migrations, starts the built-in local tally stand-in
// (e2e/mock-tally.mjs), and launches `wrangler dev --local` pointing at it.
//
// Usage:
//   pnpm dev:local [--port 8787] [--tally-port 8790] [--persist-to <dir>]
//                  [--skip-migrate] [--no-mock-tally]
import { execFileSync, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./lib/cli.mjs";
import { E2E_TALLY_KEY, startMockTally } from "../e2e/mock-tally.mjs";

export const DEFAULT_PORT = 8787;
export const DEFAULT_TALLY_PORT = 8790;
export const LOCAL_TALLY_KEY = E2E_TALLY_KEY;

/** @param {string[]} argv @param {Record<string, string | undefined>} [env] */
export function parseDevLocalArgs(argv, env = process.env) {
  let port = Number(env.PORT ?? DEFAULT_PORT);
  let tallyPort = Number(env.TALLY_PORT ?? DEFAULT_TALLY_PORT);
  /** @type {string | null} */
  let persistTo = env.SUBETHA_PERSIST_TO || null;
  let skipMigrate = false;
  let mockTally = !env.TALLY_KEY;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    const next = argv[i + 1];
    if (a === "--port" && next) { port = Number(next); i++; }
    else if (a.startsWith("--port=")) port = Number(a.slice(7));
    else if (a === "--tally-port" && next) { tallyPort = Number(next); i++; }
    else if (a.startsWith("--tally-port=")) tallyPort = Number(a.slice(13));
    else if (a === "--persist-to" && next) { persistTo = next; i++; }
    else if (a.startsWith("--persist-to=")) persistTo = a.slice(13);
    else if (a === "--skip-migrate") skipMigrate = true;
    else if (a === "--no-mock-tally") mockTally = false;
    else if (a === "--mock-tally") mockTally = true;
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid --port: ${port}`);
  }
  if (!Number.isInteger(tallyPort) || tallyPort < 1 || tallyPort > 65535) {
    throw new Error(`invalid --tally-port: ${tallyPort}`);
  }
  if (mockTally && port === tallyPort) {
    throw new Error(`--port and --tally-port must differ (both ${port})`);
  }

  return { port, tallyPort, persistTo, skipMigrate, mockTally };
}

/** @param {{ port: number, tallyPort: number, persistTo?: string | null, mockTally: boolean }} options */
export function buildWranglerArgs({ port, tallyPort, persistTo, mockTally }) {
  const migrateArgs = ["d1", "migrations", "apply", "DB", "--local"];
  const devArgs = ["dev", "--local", "--port", String(port)];
  if (persistTo) {
    migrateArgs.push("--persist-to", persistTo);
    devArgs.push("--persist-to", persistTo);
  }
  /** @type {Record<string, string>} */
  const vars = {
    BASE_URL: `http://localhost:${port}`,
    ...(mockTally
      ? { TALLY_ORIGIN: `http://localhost:${tallyPort}`, TALLY_KEY: LOCAL_TALLY_KEY }
      : {}),
  };
  for (const [k, v] of Object.entries(vars)) {
    devArgs.push("--var", `${k}:${v}`);
  }
  return { migrateArgs, devArgs, vars };
}

/** @param {string} rootDir */
export function wranglerBin(rootDir) {
  return join(rootDir, "workers", "api", "node_modules", ".bin", "wrangler");
}

if (isMain(import.meta.url)) {
  const opts = parseDevLocalArgs(process.argv.slice(2));
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const apiDir = join(root, "workers", "api");
  const bin = wranglerBin(root);
  const { migrateArgs, devArgs } = buildWranglerArgs(opts);
  // Keep wrangler fully local and non-interactive with no Cloudflare account needed.
  const childEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_API_TOKEN: "",
    CLOUDFLARE_ACCOUNT_ID: "",
  };

  if (!opts.skipMigrate) {
    execFileSync(bin, migrateArgs, { cwd: apiDir, env: childEnv, stdio: "inherit" });
  }

  let tallyServer = null;
  if (opts.mockTally) {
    tallyServer = startMockTally(opts.tallyPort);
    console.log(`Local tally stand-in listening on http://localhost:${opts.tallyPort}`);
  }

  console.log(`Starting SubEtha relay locally on http://localhost:${opts.port} (no Cloudflare login required)`);
  const dev = spawn(bin, devArgs, { cwd: apiDir, env: childEnv, stdio: "inherit" });
  const stop = () => {
    tallyServer?.close();
    dev.kill("SIGTERM");
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  dev.on("exit", (code) => {
    tallyServer?.close();
    process.exit(code ?? 0);
  });
}
