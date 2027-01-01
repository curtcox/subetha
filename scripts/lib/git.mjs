// What the deploy scripts ask of git, in a checkout that may hold one commit only.
import { execFileSync } from "node:child_process";

/** @param {string[]} of */
const git = (...of) => execFileSync("git", of, { encoding: "utf8" }).trim();

/** The files under `paths` that differ between a commit, fetched if need be, and the one checked out. @param {string} commit @param {string[]} paths */
export function changedSince(commit, paths) {
  git("fetch", "-q", "--depth", "1", "origin", commit);
  return git("diff", "--name-only", commit, "HEAD", "--", ...paths).split("\n").filter(Boolean);
}
