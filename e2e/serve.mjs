// Starts the relay for the e2e tests: builds the SDK bundle, the site and SubEtha Chat, applies the D1 migrations
// to a fresh local state directory, then runs `wrangler dev` on the given port. Chat is built twice: as the
// relay serves it, and as a site of its own on the next port, another origin (CHAT_ORIGIN_PLAN.md).
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startMockTwilio } from "./mock-twilio.mjs";
import { startMockDba } from "./mock-dba.mjs";
import { startMockClerk } from "./mock-clerk.mjs";
import { E2E_TALLY_KEY, startMockTally } from "./mock-tally.mjs";

const port = process.argv[2] ?? "8788";
const relay = `http://localhost:${port}`, chatPort = Number(port) + 1;
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const api = join(root, "workers/api");
const state = join(root, "e2e/.state");
const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: process.env.CI ?? "1" };
/** @param {string[]} args */
const run = (args, cwd = root, more = {}) => execFileSync("pnpm", args, { cwd, env: { ...env, ...more }, stdio: "inherit" });

if (!process.env.E2E_SKIP_BUILD) {
  run(["--filter", "@subetha/sdk", "build"]);
  run(["--filter", "@subetha/site", "build"]);
  run(["--filter", "@subetha/chat", "build"], root, { VITE_RELAY_URL: "" });
  run(["--filter", "@subetha/chat", "build"], root, { VITE_RELAY_URL: relay });
}
rmSync(state, { recursive: true, force: true });
run(["exec", "wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], api);

// Twilio is a local mock (mock-twilio.mjs) so SMS/voice escalation runs end to end.
const twilioPort = Number(port) + 2;
const twilio = startMockTwilio(twilioPort);
// devicebasedauth.org is a local mock too (mock-dba.mjs): linking, credentials, status lists.
const dbaPort = Number(port) + 3;
const dba = startMockDba(dbaPort);
const clerkPort = Number(port) + 4;
const clerk = startMockClerk(clerkPort);
// tally keeps the money (mock-tally.mjs): the meter's leases and settlements, dev play money.
const tallyPort = Number(port) + 5;
const tally = startMockTally(tallyPort);
const vars = {
  BASE_URL: relay,
  TWILIO_API_BASE: `http://localhost:${twilioPort}`,
  TWILIO_ACCOUNT_SID: "ACe2e",
  TWILIO_AUTH_TOKEN: "e2e-twilio-token",
  TWILIO_FROM: "+15005550006",
  TALLY_ORIGIN: `http://localhost:${tallyPort}`,
  TALLY_KEY: E2E_TALLY_KEY,
  DBA_ISSUER: `http://localhost:${dbaPort}`,
  DBA_STATUS_TTL: "0",
  // Lets browsers subscribe; without the private key, nothing is ever pushed.
  VAPID_PUBLIC_KEY: "BK0RdqGr2bQ3tdVhA-kUUW73nHAtrHvDjCE7p0Ar7eBOzJ00UlUfjy4zQydOV_wUvi2iRqCOqRQSEn9bmoiGW0I",
  CLERK_ISSUER: `http://localhost:${clerkPort}`,
  CLERK_AUTHORIZED_PARTIES: relay,
  CHAT_ORIGIN: `http://localhost:${chatPort}`,
};
// Chat on its own origin first: Playwright starts the tests as soon as the relay answers.
const chat = spawn("pnpm", ["exec", "wrangler", "dev", "--config", join(root, "apps/chat/wrangler.jsonc"), "--port", String(chatPort)], { cwd: api, env, stdio: "inherit" });
for (let tries = 0; !(await fetch(`http://localhost:${chatPort}/chat/`).then((r) => r.ok, () => false)); tries++) {
  if (tries > 120 || chat.exitCode !== null) { chat.kill("SIGTERM"); throw new Error(`chat didn't start on port ${chatPort}`); }
  await new Promise((r) => setTimeout(r, 500));
}
const dev = spawn("pnpm", ["exec", "wrangler", "dev", "--port", port, "--persist-to", state, ...Object.entries(vars).flatMap(([k, v]) => ["--var", `${k}:${v}`])], { cwd: api, env, stdio: "inherit" });
const stop = () => { twilio.close(); dba.close(); clerk.close(); tally.close(); chat.kill("SIGTERM"); dev.kill("SIGTERM"); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
dev.on("exit", (code) => { chat.kill("SIGTERM"); process.exit(code ?? 0); });
