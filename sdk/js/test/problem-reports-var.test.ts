import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { problemReportsVar } from "../../../scripts/problem-reports-var.mjs";
import { generateSealingKey } from "../src/protocol/index.ts";

describe("PROBLEM_REPORTS for a deploy (^diag-relay-variable)", () => {
  it("passes on the line reports init prints, and nothing when unset", async () => {
    const { publicJwk: key } = await generateSealingKey(), line = JSON.stringify({ topic: "@acme/reports", key, days: 30 });
    expect(JSON.parse(await problemReportsVar(`\n ${line} \n`))).toEqual({ topic: "@acme/reports", key: { kty: "EC", crv: "P-256", x: key.x, y: key.y }, days: 30 });
    for (const unset of [undefined, "", " \n"]) expect(await problemReportsVar(unset)).toBe("");
  });

  it("stops the deploy for a wrong one, without repeating it", async () => {
    const { publicJwk: key, privateJwk } = await generateSealingKey(), good = { topic: "@acme/reports", key, days: 30 };
    const wrong: [unknown, RegExp][] = [
      [{ ...good, key: privateJwk }, /PRIVATE key/], [{ ...good, topic: "@me/reports" }, /in full/], [{ ...good, topic: "t_abcdefghijklmnop" }, /in full/], [{ ...good, topic: undefined }, /in full/],
      [{ ...good, key: undefined }, /public P-256/], [{ ...good, key: { ...key, x: key.y } }, /curve/], [{ ...good, days: undefined }, /days/], [{ ...good, days: 91 }, /days/],
      [{ ...good, token: "se_x" }, /only topic, key and days/], [[good], /only|in full/], [null, /in full/],
    ];
    for (const [value, why] of wrong) {
      const said = await problemReportsVar(JSON.stringify(value)).then(() => "accepted", (e: Error) => e.message);
      expect(said).toMatch(why);
      expect(said).not.toContain(privateJwk.d);
    }
    await expect(problemReportsVar("@acme/reports")).rejects.toThrow(/isn't JSON/);
  });
});
