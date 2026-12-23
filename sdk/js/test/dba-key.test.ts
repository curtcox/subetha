import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { parseKeyArgs, setUpKey } from "../../../scripts/dba-key.mjs";

const OPTIONS = { secret: "DBA_API_KEY", env: "production", audience: "relay.example", repo: "owner/relay", deploy: true };

/** The programs the script runs; `fails` names the calls that do not work, by a part of their command line. */
function world({ fails = [] as string[], help = "  dba keys forget KEY", online = true, keys = [] as { id: string; name: string; revoked_at?: number }[] } = {}) {
  const calls: string[] = [];
  const said: string[] = [];
  let runs = 0;
  const call = (program: string, args: string[]) => {
    const line = [program, ...args].join(" ");
    calls.push(line);
    return { line, ok: !fails.some((part) => line.includes(part)) };
  };
  return {
    calls,
    said,
    io: {
      read(program: string, args: string[]) {
        const { line, ok } = call(program, args);
        if (!ok) throw new Error(`${program} failed`);
        if (line === "dba help") return help;
        if (line.includes("keys list")) return JSON.stringify({ items: keys });
        if (line.includes("run list")) return JSON.stringify([{ databaseId: runs }]);
        return "";
      },
      run(program: string, args: string[]) {
        const { line, ok } = call(program, args);
        if (ok && line.startsWith("gh workflow run")) runs++;
        return ok;
      },
      config: async () => ({ devicebasedauth: { online_decisions: online } }),
      sleep: async () => {},
      say: (line: string) => said.push(line),
    },
  };
}

const old = [
  { id: "key_old", name: "relay.example DBA_API_KEY production" },
  { id: "key_gone", name: "relay.example DBA_API_KEY production", revoked_at: 1 },
  { id: "key_other", name: "Something else" },
];
const revoked = (calls: string[]) => calls.filter((line) => line.includes("keys revoke"));

describe("scripts/dba-key.mjs (^dba-key-setup)", () => {
  it("makes a key for one site, pipes it into the environment's secret, deploys, checks, then revokes the old one", async () => {
    const w = world({ keys: old });
    await setUpKey(OPTIONS, w.io);
    const at = (part: string) => w.calls.findIndex((line) => line.includes(part));
    expect(w.calls[at("keys create")]).toContain("--scopes authorize --aud relay.example -- gh secret set DBA_API_KEY --env production --repo owner/relay");
    expect(w.calls[at("enroll")]).toContain("--site relay.example");
    expect(at("secret list")).toBeLessThan(at("enroll"));
    expect(at("keys create")).toBeLessThan(at("gh workflow run"));
    expect(at("gh run watch 1 --exit-status")).toBeLessThan(at("keys revoke"));
    expect(revoked(w.calls)).toEqual(["dba --profile relay-key-setup keys revoke key_old"]);
    expect(w.calls.at(-1)).toBe("dba --profile relay-key-setup revoke");
  });

  it.each([
    ["the key is not stored", { fails: ["keys create"] }, "any earlier key still works"],
    ["the deploy fails", { fails: ["gh run watch"] }, "the deploy failed"],
    ["the deploy does not start", { fails: ["gh workflow run"] }, "could not be started"],
    ["the relay does not say it works", { online: false }, "does not say it works"],
  ])("leaves earlier keys working when %s, and still gives up its own access", async (_, how, message) => {
    const w = world({ keys: old, ...how });
    await expect(setUpKey(OPTIONS, w.io)).rejects.toThrow(message);
    expect(revoked(w.calls)).toEqual([]);
    expect(w.calls.at(-1)).toBe("dba --profile relay-key-setup revoke");
  });

  it("asks nobody when this computer could not finish", async () => {
    for (const how of [{ help: "  dba keys revoke KEY" }, { fails: ["gh secret list"] }]) {
      const w = world(how);
      await expect(setUpKey(OPTIONS, w.io)).rejects.toThrow();
      expect(w.calls.some((line) => line.includes("enroll"))).toBe(false);
    }
  });

  it("only stores the key with --no-deploy, and says what is left", async () => {
    const w = world({ keys: old });
    await setUpKey({ ...OPTIONS, deploy: false }, w.io);
    expect(w.calls.some((line) => line.includes("workflow"))).toBe(false);
    expect(w.said.at(-1)).toContain("then revoke key_old");
  });

  it("reads its arguments", () => {
    expect(parseKeyArgs(["DBA_EVENTS_KEY", "--repo", "a/b"])).toEqual({ secret: "DBA_EVENTS_KEY", env: "production", audience: "subetha.us", repo: "a/b", deploy: true });
    for (const bad of [[], ["TALLY_KEY"], ["constructor"], ["DBA_API_KEY", "x"], ["DBA_API_KEY", "--audience", "https://x"]]) expect(() => parseKeyArgs(bad)).toThrow();
  });
});
