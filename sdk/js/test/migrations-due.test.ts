import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lastDeployed, migrationsDue } from "../../../scripts/migrations-due.mjs";

/** GitHub with these deployments, newest first: a commit, and the states it went through. */
const github = (...deployments: [sha: string, ...states: string[]][]) => async (path: string) => {
  const id = /^deployments\/(\d+)\/statuses/.exec(path)?.[1];
  return id === undefined ? deployments.map(([sha], i) => ({ id: i, sha })) : (deployments[Number(id)] ?? []).slice(1).map((state) => ({ state }));
};

describe("scripts/migrations-due.mjs", () => {
  it("compares with the newest deployment that succeeded, not one that failed or waits", async () => {
    expect(await lastDeployed(github(["waiting", "waiting"], ["failed", "failure", "in_progress"], ["live", "success", "in_progress"], ["older", "success"]), "production")).toBe("live");
    expect(await lastDeployed(github(["older", "inactive", "success"]), "production")).toBe("older");
    expect(await lastDeployed(github(["failed", "failure"]), "production")).toBeNull();
    expect(await lastDeployed(async () => ({ message: "Not Found" }), "production")).toBeNull();
  });

  it("has nothing to migrate only when the migrations are known to be the same", async () => {
    expect(await migrationsDue(async () => "live", () => [])).toEqual([]);
    expect(await migrationsDue(async () => "live", (since) => [`${since}.sql`])).toEqual(["live.sql"]);
    expect(await migrationsDue(async () => null, () => [])).toEqual(["no earlier deployment is known"]);
    expect(await migrationsDue(async () => { throw new Error("GitHub answered 500"); }, () => [])).toEqual(["the last deployment could not be compared: GitHub answered 500"]);
    expect(await migrationsDue(async () => "live", () => { throw new Error("no such commit"); })).toEqual(["the last deployment could not be compared: no such commit"]);
  });
});

describe("the Cloudflare token in workflows", () => {
  const folder = new URL("../../../.github/workflows/", import.meta.url);
  const workflows = readdirSync(folder).map((file) => ({ file, text: readFileSync(new URL(file, folder), "utf8") })).filter(({ text }) => text.includes("secrets.CLOUDFLARE_API_TOKEN"));

  it("reaches single steps, never a whole job, whose installs run other people's code", () => {
    expect(workflows.map(({ file }) => file).sort()).toEqual(["deploy-chat.yml", "deploy-env.yml", "deploy.yml", "restore-drill.yml"]);
    for (const { file, text } of workflows) expect(text, file).not.toMatch(/^ {6}CLOUDFLARE_API_TOKEN:/m);
  });
});
