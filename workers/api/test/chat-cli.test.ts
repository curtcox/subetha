// Phase 1 exit criterion (CHAT_PLAN.md §9): the `subetha` CLI runs a workspace end to end against
// the relay — create, invite, join, channels, post, thread, react, edit, history, DM, delete.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { main, type Config } from "../../../sdk/js/src/cli.ts";
import { BASE, bootstrap } from "./helpers.ts";

/** Runs one `subetha …` command as `token`, returning what it printed. */
async function cli(token: string, ...argv: string[]): Promise<string[]> {
  return cliWith({}, token, ...argv);
}
/** The same, with a config file that persists between runs (`cfg`). */
async function cliWith(cfg: Config, token: string, ...argv: string[]): Promise<string[]> {
  const out: string[] = [], err: string[] = [];
  const code = await main(argv, {
    out: (s: string) => out.push(s), err: (s: string) => err.push(s),
    env: { SUBETHA_TOKEN: token, SUBETHA_URL: BASE },
    readConfig: async () => ({ ...cfg }), writeConfig: async (c: Config) => { for (const k of Object.keys(cfg)) delete (cfg as Record<string, unknown>)[k]; Object.assign(cfg, c); },
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as string, init)) as typeof fetch,
  }, async () => "");
  if (code !== 0) throw new Error(`subetha ${argv.join(" ")} exited ${code}: ${err.join("\n")}`);
  return out;
}

describe("subetha chat against the relay", () => {
  it("shares invite links with credit, joins one with no account, and revokes for a refund", async () => {
    const alice = await bootstrap("clinv", 30);
    await cli(alice.token, "chat", "create");
    const [link] = await cli(alice.token, "chat", "invite", "clinv", "--max-uses", "2", "--credit", "4", "--expires", "2d");
    // No token: the link and a handle make an account, which gets the credit.
    const joined = await cli("", "chat", "join", link!, "--handle", "clinv-ada");
    expect(joined[0]).toBe("joined @clinv as @clinv-ada (member), with $4.00 of credit");
    expect(joined[1]).toMatch(/^created account @clinv-ada; its token \(shown once\): se_\S+\nsave it with: subetha login se_/);
    const [line] = await cli(alice.token, "chat", "invites", "clinv");
    expect(line).toMatch(/^invite_\S+  open  member\/human  1\/2 used  \$4\.00 each  expires /);
    const id = line!.split(" ")[0]!;
    expect(await cli(alice.token, "chat", "invite", "revoke", "clinv", id)).toEqual([`revoked ${id}; $4.00 of unclaimed credit returned`]);
    // Joining by workspace and code still works.
    const code = (await cli(alice.token, "chat", "invite", "clinv")).at(0)!.split("/").at(-1)!;
    const bob = await bootstrap("clinv-bob", 1);
    expect(await cli(bob.token, "chat", "join", "clinv", code, "--handle", "bob")).toEqual(["joined @clinv as @bob (member)"]);
  });

  it("encrypts and decrypts in end-to-end encrypted rooms with the machine's chat device key", async () => {
    const alice = await bootstrap("clie2e", 5);
    const bob = await bootstrap("clie2e-bob", 5);
    const aCfg: Config = {}, bCfg: Config = {};
    const a = (...argv: string[]) => cliWith(aCfg, alice.token, ...argv);
    const b = (...argv: string[]) => cliWith(bCfg, bob.token, ...argv);
    await a("chat", "create");
    const [link] = await a("chat", "invite", "clie2e");
    await b("chat", "join", link!, "--handle", "bob");
    expect(await a("chat", "channel", "create", "clie2e", "vault", "--encrypted")).toEqual(["created #vault (@clie2e/c_vault), end-to-end encrypted"]);
    expect(aCfg.chatDeviceSeed).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await a("chat", "channel", "add", "clie2e/vault", "bob");
    expect((await b("chat", "keys", "clie2e/vault"))[0]).toMatch(/^no key for this device yet/);
    const shared = await a("chat", "keys", "clie2e/vault");
    expect(shared[0]).toMatch(/^key \S+ \(this device holds 1\)$/);
    expect(shared.slice(1).every((l) => l.endsWith("✓"))).toBe(true);

    const [posted] = await b("chat", "post", "clie2e/vault", "the", "code", "is", "**42**");
    const id = posted!.replace("posted ", "");
    expect((await a("chat", "history", "clie2e/vault"))[0]).toMatch(new RegExp(`@bob: the code is \\*\\*42\\*\\*   ${id}$`));
    await b("chat", "edit", "clie2e/vault", id, "the code is 7");
    expect((await a("chat", "history", "clie2e/vault"))[0]).toMatch(/@bob: the code is 7  · \(edited\)/);
    // Without the key (a fresh machine) it stays encrypted.
    expect((await cli(alice.token, "chat", "history", "clie2e/vault"))[0]).toMatch(/@bob: \(encrypted\)/);
    expect(await a("chat", "channels", "clie2e")).toContain("#vault (encrypted)  2 members");
    expect((await a("chat", "devices", "clie2e"))[0]).toMatch(/^dev_[a-z2-7]{52}  cli  /);

    const [dm] = await a("chat", "dm", "clie2e", "bob", "secret", "hello", "--encrypted");
    const room = dm!.split(" to ")[1]!;
    expect((await b("chat", "history", room))[0]).toMatch(/@clie2e: secret hello/);
  });

  it("runs a workspace end to end", async () => {
    const alice = await bootstrap("clico", 5);
    const bob = await bootstrap("clico-bob", 5);
    expect(await cli(alice.token, "chat", "create", "--name", "CLI Co")).toEqual(["created workspace @clico with #general"]);
    const [link] = await cli(alice.token, "chat", "invite", "clico");
    expect(link).toMatch(/\/join\/@clico\/inv_[a-z2-7]+$/);
    expect(await cli(bob.token, "chat", "join", link!, "--handle", "bob")).toEqual(["joined @clico as @bob (member)"]);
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
    expect(await cli(alice.token, "chat", "members", "clico")).toEqual(["@bob  member  invited by @clico", "@clico  owner"]);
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
    const everywhere = (await cli(alice.token, "chat", "search", "--all", "walrus")).flatMap((l) => l.split("\n"));
    expect(everywhere[0]).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\dZ  @clisx #general  @clisx: the walrus plan$/);
    const lines = (await cli(alice.token, "chat", "export", "clisx/general")).map((l) => JSON.parse(l) as { id: string; message?: string; seq: number });
    expect(lines.find((m) => m.id === id)?.message).toBe("the walrus plan");
    const feed = await cli(alice.token, "chat", "feed", "clisx", "--search", "walrus");
    expect(feed[0]).toMatch(/^"walrus" in @clisx \(/);
  });
});
