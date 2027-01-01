#!/usr/bin/env node
// The deploy of SubEtha Chat's own site (.github/workflows/deploy-chat.yml, CHAT_ORIGIN_PLAN.md):
//
//   node scripts/chat-site.mjs due https://chat.subetha.us      whether what chat is built from has changed since
//                                                               the commit that is live there
//   node scripts/chat-site.mjs smoke https://chat.subetha.us --relay https://subetha.us [--commit SHA]
//
// It needs nothing installed.
import { appendFileSync } from "node:fs";
import { isMain, parseArgs, pollUntil, wait } from "./lib/cli.mjs";
import { changedSince } from "./lib/git.mjs";

/** Everything the site is built from and deployed with. */
const BUILT_FROM = ["apps/chat", "sdk/js", "apps/site/public/sw.js", "apps/site/public/static", "package.json", "pnpm-lock.yaml", "tsconfig.base.json", "scripts/chat-site.mjs", ".github/workflows/deploy-chat.yml"];
// A new domain's certificate can take several minutes.
const FIRST_ANSWER_MS = 10 * 60_000;

/** @typedef {import("./lib/cli.mjs").Fetch} Fetch */

/** The commit that is live at a chat site. @param {string} site @param {Fetch} fetchImpl @returns {Promise<string>} */
async function liveCommit(site, fetchImpl) {
  const r = await fetchImpl(`${site}/version.json`, { cache: "no-store" });
  const { commit } = /** @type {{ commit?: unknown }} */ (r.ok ? await r.json() : {});
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${site}/version.json names no commit (${r.status})`);
  return commit;
}

/**
 * Why to deploy: the files that changed, or why that isn't known. Empty when what is live is the same.
 * @param {string} site @param {{ fetchImpl?: Fetch, changed?: (since: string, paths: string[]) => string[] }} [with_]
 */
export async function chatSiteDue(site, { fetchImpl = fetch, changed = changedSince } = {}) {
  try { return changed(await liveCommit(site, fetchImpl), BUILT_FROM); }
  catch (e) { return [`what is live could not be compared: ${e instanceof Error ? e.message : String(e)}`]; }
}

/**
 * Checks that the site serves the commit just deployed, if one is named, and that it and its relay work
 * together as a browser needs them to. Throws at the first thing that doesn't hold.
 * @param {{ site: string, relay: string, commit?: string, fetchImpl?: Fetch, sleep?: (ms: number) => Promise<void>, timeoutMs?: number }} o
 */
export async function chatSiteSmoke({ site, relay, commit, fetchImpl = fetch, sleep = wait, timeoutMs = FIRST_ANSWER_MS }) {
  /** @param {unknown} ok @param {string} what */
  const check = (ok, what) => { if (!ok) throw new Error(what); };
  let last = "no answer";
  await pollUntil(async () => {
    try { last = await liveCommit(site, fetchImpl); return !commit || last === commit; }
    catch (e) { last = e instanceof Error ? e.message : String(e); return false; }
  }, { timeoutMs, intervalMs: 10_000, label: `${site} to serve ${commit ?? "chat"}`, sleep }).catch((e) => { throw new Error(`${e.message} (last: ${last})`); });

  check((await fetchImpl(`${site}/`)).url.endsWith("/chat/"), `${site}/ doesn't lead to /chat/`);
  const page = await fetchImpl(`${site}/chat/@someone/general`), html = await page.text();
  check(page.ok && html.includes('id="root"'), `a link to a channel doesn't open the app (${page.status})`);
  const policy = page.headers.get("content-security-policy") ?? "";
  check(policy.includes(`connect-src ${relay} `) && policy.includes("frame-ancestors 'none'"), `the page's policy is wrong: ${policy || "none"}`);
  const script = /<script[^>]+src="(\/chat\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  const app = script ? await fetchImpl(site + script) : null;
  check(app?.ok && /javascript/.test(app.headers.get("content-type") ?? ""), `the app's script doesn't load: ${script ?? "none in the page"}`);
  check((await app?.text())?.includes(relay), `the app wasn't built for ${relay}`);

  // What the browser asks before each signed-in call, and where the console sends people back to.
  const allowed = await fetchImpl(`${relay}/v1/app-sessions`, { method: "OPTIONS", headers: { origin: site, "access-control-request-method": "GET", "access-control-request-headers": "authorization" } });
  check(["*", site].includes(allowed.headers.get("access-control-allow-origin") ?? "") && /authorization/i.test(allowed.headers.get("access-control-allow-headers") ?? ""), `${relay} refuses calls from ${site}`);
  const { apps = [] } = /** @type {{ apps?: { url: string }[] }} */ (await (await fetchImpl(`${relay}/v1/config`, { headers: { origin: site } })).json());
  // Once chat has moved (CHAT_MOVED), the relay leads its old address on to this one.
  const old = await fetchImpl(`${relay}/chat/@someone/general?reply=1`, { redirect: "manual" }), to = old.headers.get("location");
  check(to === null || to === `${site}/chat/@someone/general?reply=1`, `${relay}/chat/ leads to ${to}`);
  check(apps.some((a) => a.url === `${site}/chat/`), `${relay} doesn't list ${site}/chat/ as an app, so nobody can sign in there (CHAT_ORIGIN)`);
}

if (isMain(import.meta.url)) {
  const [command, site = ""] = process.argv.slice(2), { commit, relay } = parseArgs(process.argv.slice(4));
  if (command === "due") {
    const why = await chatSiteDue(site);
    console.log(why.length ? `Deploying to ${site}:\n${why.map((w) => `- ${w}`).join("\n")}` : `${site} already has everything chat is built from.`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `due=${why.length > 0}\n`);
  } else if (command === "smoke" && site && relay) {
    await chatSiteSmoke({ site, relay, ...(commit ? { commit } : {}) });
    console.log(`${site} works with ${relay}.`);
  } else {
    console.error("usage: chat-site.mjs due SITE | smoke SITE --relay URL [--commit SHA]");
    process.exit(2);
  }
}
