#!/usr/bin/env node
// Makes this relay's devicebasedauth.org key, stores it, deploys it and checks it (^dba-key-setup):
//
//   node scripts/dba-key.mjs DBA_API_KEY     online decisions (scope authorize)
//   node scripts/dba-key.mjs DBA_EVENTS_KEY  site events (scope events:issue)
//
//   --repo OWNER/NAME      the GitHub repository that deploys the relay (default: this checkout's)
//   --env NAME             its GitHub environment (default production)
//   --audience DOMAIN      the relay's domain at devicebasedauth.org (default subetha.us)
//   --no-deploy            only store the key
//
// The owner approves each step at devicebasedauth.org, signed in to the account that owns the
// audience. The key is good for that audience only. Its secret goes from the `dba` CLI straight to
// `gh secret set`: never to a file, an argument, the terminal or this script. Run it again to replace
// the key: the old ones are revoked once the new one is live, and never if anything failed.
import { execFileSync, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { isMain, wait } from "./lib/cli.mjs";

const ISSUER_AUDIENCE = "devicebasedauth.org";
const PROFILE = "relay-key-setup";
/** A command that came with 0.3.0, as did giving a secret to a command, --aud on a key and --site. */
const DBA_HAS = "dba keys forget";
const WORKFLOW = "deploy.yml";

/**
 * @typedef {{ secret: keyof typeof KEYS, env: string, audience: string, repo?: string, deploy: boolean }} KeyOptions
 * @typedef {object} KeyIo
 * @property {(program: string, args: string[]) => string} read answers a program's output, and throws when it fails
 * @property {(program: string, args: string[]) => boolean} run shows a program's output, and answers whether it worked
 * @property {(domain: string) => Promise<any>} config reads the relay's /v1/config
 * @property {(ms: number) => Promise<void>} sleep
 * @property {(line: string) => void} say
 */

export const KEYS = {
  DBA_API_KEY: { scope: "authorize", works: /** @param {any} config */ (config) => config?.devicebasedauth?.online_decisions === true },
  DBA_EVENTS_KEY: { scope: "events:issue", works: null },
};

/** @param {string[]} argv @returns {KeyOptions} */
export function parseKeyArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: "string" },
      env: { type: "string", default: "production" },
      audience: { type: "string", default: "subetha.us" },
      "no-deploy": { type: "boolean", default: false },
    },
  });
  const [secret, ...rest] = positionals;
  if (!Object.hasOwn(KEYS, secret ?? "") || rest.length) throw new Error(`usage: node scripts/dba-key.mjs ${Object.keys(KEYS).join("|")} [--repo OWNER/NAME] [--env NAME] [--audience DOMAIN] [--no-deploy]`);
  if (!/^[a-z0-9.-]{1,253}$/.test(values.audience)) throw new Error("--audience must be a domain");
  return { secret: /** @type {keyof typeof KEYS} */ (secret), env: values.env, audience: values.audience, repo: values.repo, deploy: !values["no-deploy"] };
}

/** What the setup device may do: ask for keys (each waits for the owner) and revoke them. */
const SETUP_GRANT = { actions: ["dba:keys:read", "dba:keys:write"], limits: { spend_usd_per_month: 0.05 } };

/** @param {KeyOptions} options @param {KeyIo} io */
export async function setUpKey({ secret, env, audience, repo: given, deploy }, io) {
  const dba = ["--profile", PROFILE];
  const { scope, works } = KEYS[secret];
  if (!io.read("dba", ["help"]).includes(DBA_HAS)) throw new Error("the dba CLI must be 0.3.0 or later: npm install -g @devicebasedauth/cli");
  const repo = given ?? io.read("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
  // Before anyone is asked: can this computer store the secret at all?
  io.read("gh", ["secret", "list", "--env", env, "--repo", repo]);

  io.say(`Approve this computer at ${ISSUER_AUDIENCE}, signed in to the account that owns ${audience}.`);
  // --site: only that account can approve, since DBA refuses a key from any other once the relay uses it.
  const enrolled = io.run("dba", [...dba, "enroll", "--force", "--aud", ISSUER_AUDIENCE, "--site", audience, "--name", "Relay key setup", "--lifetime", "86400", "--grant", JSON.stringify(SETUP_GRANT)]);
  if (!enrolled) throw new Error("this computer was not approved; nothing was changed");
  try {
    const name = `${audience} ${secret} ${env}`;
    /** @type {{ id: string, name: string, revoked_at?: string | number | null }[]} */
    const items = JSON.parse(io.read("dba", [...dba, "keys", "list", "--json"])).items;
    const before = items.filter((key) => key.name === name && !key.revoked_at);
    io.say(`Now approve the key "${name}".`);
    const stored = io.run("dba", [...dba, "keys", "create", "--name", name, "--scopes", scope, "--aud", audience, "--", "gh", "secret", "set", secret, "--env", env, "--repo", repo]);
    if (!stored) throw new Error(`the key was not stored in ${repo}; any earlier key still works`);
    if (!deploy) {
      io.say(`${secret} is stored. It is live after the next deploy${before.length ? `; then revoke ${before.map((key) => key.id).join(", ")}` : ""}.`);
      return;
    }
    await deployAndWait({ repo, secret, audience, works, checked: env === "production" }, io);
    for (const { id } of before) if (!io.run("dba", [...dba, "keys", "revoke", id])) throw new Error(`the new key is live, but ${id} could not be revoked: revoke it at ${ISSUER_AUDIENCE}`);
    io.say(`${secret} is live.${before.length ? ` Revoked ${before.length} earlier.` : ""}`);
  } finally {
    // The access was only for this; it would end by itself within a day.
    if (!io.run("dba", [...dba, "revoke"])) io.say(`This computer's setup access could not be revoked. It ends within a day, or: dba --profile ${PROFILE} revoke`);
  }
}

/**
 * Deploy, wait for it, and ask the relay. Throws, leaving every key as it is, unless all of it worked.
 * @param {{ repo: string, secret: string, audience: string, works: ((config: any) => boolean) | null, checked: boolean }} deploy
 * @param {KeyIo} io
 */
async function deployAndWait({ repo, secret, audience, works, checked }, io) {
  const at = ["--repo", repo];
  const latest = () => JSON.parse(io.read("gh", ["run", "list", "--workflow", WORKFLOW, "--event", "workflow_dispatch", "--limit", "1", "--json", "databaseId", ...at]))[0]?.databaseId;
  const old = latest();
  /** @param {string} what */
  const undone = (what) => new Error(`${secret} is stored, but ${what}. Earlier keys were left working; once a deploy succeeds, revoke them`);
  if (!io.run("gh", ["workflow", "run", WORKFLOW, ...at])) throw undone("the deploy could not be started");
  let run = old;
  for (let tries = 0; run === old && tries < 15; tries++) {
    await io.sleep(2000);
    run = latest();
  }
  if (run === old) throw undone("its deploy did not appear");
  if (!io.run("gh", ["run", "watch", String(run), "--exit-status", "--interval", "15", ...at])) throw undone(`the deploy failed (gh run view ${run} --log-failed)`);
  if (works && checked && !works(await io.config(audience).catch(() => null))) throw undone(`https://${audience}/v1/config does not say it works`);
}

if (isMain(import.meta.url)) {
  /** @type {KeyIo} */
  const io = {
    read: (program, args) => execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
    run: (program, args) => spawnSync(program, args, { stdio: "inherit" }).status === 0,
    config: async (domain) => (await fetch(`https://${domain}/v1/config`, { signal: AbortSignal.timeout(15_000) })).json(),
    sleep: wait,
    say: (line) => console.log(line),
  };
  try {
    await setUpKey(parseKeyArgs(process.argv.slice(2)), io);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
