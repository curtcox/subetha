import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { buildWranglerArgs, DEFAULT_PORT, DEFAULT_TALLY_PORT, LOCAL_TALLY_KEY, parseDevLocalArgs } from "../../../scripts/dev-local.mjs";

describe("scripts/dev-local.mjs (^local-mode, PRINCIPLES.md §3.3.3)", () => {
  it("uses sensible defaults with built-in mock tally enabled when TALLY_KEY is unset", () => {
    const opts = parseDevLocalArgs([], {});
    expect(opts).toEqual({
      port: DEFAULT_PORT,
      tallyPort: DEFAULT_TALLY_PORT,
      persistTo: null,
      skipMigrate: false,
      mockTally: true,
    });
    const { migrateArgs, devArgs, vars } = buildWranglerArgs(opts);
    expect(migrateArgs).toEqual(["d1", "migrations", "apply", "DB", "--local"]);
    expect(vars).toEqual({
      BASE_URL: "http://localhost:8787",
      TALLY_ORIGIN: "http://localhost:8790",
      TALLY_KEY: LOCAL_TALLY_KEY,
    });
    expect(devArgs).toContain("--local");
    expect(devArgs).toContain("--port");
    expect(devArgs).toContain("8787");
    expect(devArgs).toContain(`TALLY_KEY:${LOCAL_TALLY_KEY}`);
  });

  it("supports custom ports, --persist-to, --skip-migrate, and --no-mock-tally", () => {
    const opts = parseDevLocalArgs(
      ["--port", "8799", "--tally-port=8801", "--persist-to", "/tmp/st", "--skip-migrate", "--no-mock-tally"],
      {},
    );
    expect(opts).toEqual({
      port: 8799,
      tallyPort: 8801,
      persistTo: "/tmp/st",
      skipMigrate: true,
      mockTally: false,
    });
    const { migrateArgs, devArgs, vars } = buildWranglerArgs(opts);
    expect(migrateArgs).toEqual(["d1", "migrations", "apply", "DB", "--local", "--persist-to", "/tmp/st"]);
    expect(vars).toEqual({ BASE_URL: "http://localhost:8799" });
    expect(devArgs).not.toContain(`TALLY_KEY:${LOCAL_TALLY_KEY}`);
  });

  it("disables mock tally automatically when TALLY_KEY is provided in env unless --mock-tally overrides", () => {
    expect(parseDevLocalArgs([], { TALLY_KEY: "tly_custom" }).mockTally).toBe(false);
    expect(parseDevLocalArgs(["--mock-tally"], { TALLY_KEY: "tly_custom" }).mockTally).toBe(true);
  });

  it("rejects invalid or colliding ports", () => {
    expect(() => parseDevLocalArgs(["--port", "0"], {})).toThrow(/invalid --port/);
    expect(() => parseDevLocalArgs(["--tally-port", "99999"], {})).toThrow(/invalid --tally-port/);
    expect(() => parseDevLocalArgs(["--port", "8787", "--tally-port", "8787"], {})).toThrow(/must differ/);
  });
});
