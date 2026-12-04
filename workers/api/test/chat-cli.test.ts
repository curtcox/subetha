// Phase 1 exit criterion (CHAT_PLAN.md §9): the `subetha` CLI runs a workspace end to end against
// the relay — create, invite, join, channels, post, thread, react, edit, history, DM, delete.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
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

  it("searches and exports (Phase 8)", async () => {
    const alice = await bootstrap("clisx", 5);
    await cli(alice.token, "chat", "create");
    const [posted] = await cli(alice.token, "chat", "post", "clisx/general", "the", "walrus", "plan");
    const id = posted!.replace("posted ", "");
    let found: string[] = [];
    await vi.waitFor(async () => { found = (await cli(alice.token, "chat", "search", "clisx", "walrus", "in:#general")).flatMap((l) => l.split("\n")); expect(found, found.join("|")).toHaveLength(2); }, { timeout: 3000, interval: 25 });
    expect(found[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\dZ  #general  @clisx: the walrus plan$/);
    expect(found[1]).toBe(`    ${(env as { BASE_URL: string }).BASE_URL}/chat/@clisx/general/${id}`);
    expect(await cli(alice.token, "chat", "search", "clisx", "narwhal")).toEqual(["nothing found for narwhal"]);
    const lines = (await cli(alice.token, "chat", "export", "clisx/general")).map((l) => JSON.parse(l) as { id: string; message?: string; seq: number });
    expect(lines.find((m) => m.id === id)?.message).toBe("the walrus plan");
    const feed = await cli(alice.token, "chat", "feed", "clisx", "--search", "walrus");
    expect(feed[0]).toMatch(/^"walrus" in @clisx \(/);
  });
});
