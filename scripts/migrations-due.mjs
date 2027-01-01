#!/usr/bin/env node
// Whether D1 must be migrated before this commit is deployed: whether workers/api/migrations differs from
// the commit last deployed to an environment. deploy.yml asks before its job `migrate`, since the token
// that deploys the Worker may not ask the database. When it can't tell, the answer is yes, and a person looks.
//
//   GITHUB_TOKEN=… node scripts/migrations-due.mjs production
//
// It needs nothing installed. Ask about production: only a deployment uses that environment, and it comes after
// both databases were migrated. The nightly checks count as deployments of staging.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isMain } from "./lib/cli.mjs";

const MIGRATIONS = "workers/api/migrations";

/** Asks GitHub's API for a path of the repository's. @typedef {(path: string) => Promise<unknown>} Ask */

/** The items of a list, or none when the answer is no list. @param {unknown} answer @returns {any[]} */
const items = (answer) => (Array.isArray(answer) ? answer.filter((o) => typeof o === "object" && o !== null) : []);

/** The commit of the newest deployment that succeeded, or null. An older one stays listed as a success. @param {Ask} ask @param {string} environment */
export async function lastDeployed(ask, environment) {
  for (const { id, sha } of items(await ask(`deployments?environment=${encodeURIComponent(environment)}&per_page=30`))) {
    if (typeof id !== "number" || typeof sha !== "string") continue;
    if (items(await ask(`deployments/${id}/statuses?per_page=100`)).some((status) => status.state === "success")) return sha;
  }
  return null;
}

/**
 * What to look at before this commit is deployed: the migrations that differ, or why that isn't known.
 * @param {() => Promise<string | null>} deployed @param {(since: string) => string[]} changed
 */
export async function migrationsDue(deployed, changed) {
  try {
    const since = await deployed();
    return since === null ? ["no earlier deployment is known"] : changed(since);
  } catch (e) {
    return [`the last deployment could not be compared: ${e instanceof Error ? e.message : String(e)}`];
  }
}

/** @param {string[]} of */
const git = (...of) => execFileSync("git", of, { encoding: "utf8" }).trim();

/** The migrations that differ between a commit, fetched if need be, and the one checked out. @param {string} commit */
function changedSince(commit) {
  git("fetch", "-q", "--depth", "1", "origin", commit);
  return git("diff", "--name-only", commit, "HEAD", "--", MIGRATIONS).split("\n").filter(Boolean);
}

if (isMain(import.meta.url)) {
  const { GITHUB_API_URL = "https://api.github.com", GITHUB_REPOSITORY = "", GITHUB_TOKEN = "", GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  /** @type {Ask} */
  const ask = async (path) => {
    const r = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, { headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
    return r.json();
  };
  const found = await migrationsDue(() => lastDeployed(ask, process.argv[2] ?? "production"), changedSince);
  const says = found.length ? `The databases must be migrated first:\n\n${found.map((f) => `- ${f}`).join("\n")}` : "The databases are as the last deployment left them.";
  console.log(says);
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${says}\n`);
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `due=${found.length > 0}\n`);
}
