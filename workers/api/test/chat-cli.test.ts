// Phase 1 exit criterion (CHAT_PLAN.md §9): the `subetha` CLI runs a workspace end to end against
// the relay — create, invite, join, channels, post, thread, react, edit, history, DM, delete.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { main, type Config } from "../../../sdk/js/src/cli.ts";
import { BASE, bootstrap } from "./helpers.ts";

/** Runs one `subetha …` command as `token`, returning what it printed. */
async function cli(token: string, ...argv: string[]): Promise<string[]> {
  const out: string[] = [], err: string[] = [];
  const cfg: Config = {};
  const code = await main(argv, {
    out: (s: string) => out.push(s), err: (s: string) => err.push(s),
    env: { SUBETHA_TOKEN: token, SUBETHA_URL: BASE },
    readConfig: async () => cfg, writeConfig: async () => {},
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as string, init)) as typeof fetch,
  }, async () => "");
  if (code !== 0) throw new Error(`subetha ${argv.join(" ")} exited ${code}: ${err.join("\n")}`);
  return out;
}

describe("subetha chat against the relay", () => {
  it("runs a workspace end to end", async () => {
    const alice = await bootstrap("clico", 5);
    const bob = await bootstrap("clico-bob", 5);
    expect(await cli(alice.token, "chat", "create", "--name", "CLI Co")).toEqual(["created workspace @clico with #general"]);
    const [code] = await cli(alice.token, "chat", "invite", "clico");
    expect(code).toMatch(/^inv_/);
    expect(await cli(bob.token, "chat", "join", "clico", code!, "--handle", "bob")).toEqual(["joined @clico as @bob (member)"]);
    expect(await cli(alice.token, "chat", "channel", "create", "clico", "ops", "--description", "Operations")).toEqual(["created #ops (@clico/c_ops)"]);
    expect(await cli(bob.token, "chat", "channels", "clico")).toEqual(["#general  2 members", "#ops  2 members"]);

    const [posted] = await cli(bob.token, "chat", "post", "clico/ops", "Deploying", "*now*", "@clico");
    const root = posted!.replace("posted ", "");
    await cli(alice.token, "chat", "reply", "clico/ops", root, "ship it");
    await cli(alice.token, "chat", "react", "clico/ops", root, ":rocket:");
    await cli(bob.token, "chat", "edit", "clico/ops", root, "Deployed");
    const history = await cli(bob.token, "chat", "history", "clico/ops");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatch(new RegExp(`^\\[\\d\\d:\\d\\d\\] @bob: Deployed  · \\(edited\\) · 1 reply · :rocket: 1   ${root}$`));
    const thread = await cli(bob.token, "chat", "thread", "clico/ops", root);
    expect(thread[1]).toMatch(/ ↳ @clico: ship it /);

    const [dm] = await cli(bob.token, "chat", "dm", "clico", "clico", "psst");
    const room = dm!.split(" to ")[1]!;
    expect((await cli(alice.token, "chat", "history", room))[0]).toMatch(/@bob: psst/);

    await cli(bob.token, "chat", "delete", "clico/ops", root);
    expect((await cli(alice.token, "chat", "history", "clico/ops"))[0]).toMatch(/@bob: \(message deleted\)/);
    expect(await cli(alice.token, "chat", "members", "clico")).toEqual(["@bob  member", "@clico  owner"]);
  });
});
