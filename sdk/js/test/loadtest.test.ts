import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { evaluateSlo, parseArgs, percentile, summarizeLoadRun } from "../../../scripts/loadtest.mjs";

describe("loadtest runner helpers (^load-tests-harness)", () => {
  it("parses CLI flags in both --k v and --k=v forms", () => {
    expect(parseArgs(["--topic", "@me/t", "--transport=ws", "--max-errors", "0", "--dry"])).toEqual({
      topic: "@me/t",
      transport: "ws",
      "max-errors": "0",
      dry: "1",
    });
  });

  it("computes percentiles, summary metrics, and SLO pass/fail verdicts", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([10, 50, 20, 40, 30], 50)).toBe(30);
    const summary = summarizeLoadRun({
      topic: "@acme/c_load",
      transport: "ws",
      subscribers: 10,
      publishers: 2,
      messages: 100,
      elapsedS: 2,
      pubLatencies: [20, 30, 40, 120],
      recvLatencies: [30, 50, 80, 250],
      delivered: 995,
      errors: 0,
    });
    expect(summary).toMatchObject({
      publish_rps: 50,
      expected: 1000,
      delivery_pct: 99.5,
      publish_ms: { p50: 40, p95: 120, p99: 120 },
      delivery_ms: { p50: 80, p95: 250, p99: 250 },
    });
    expect(evaluateSlo(summary, { maxErrors: 0, maxP95Ms: 150, maxDeliveryP95Ms: 300, minRps: 40, minDeliveryPct: 99 }).ok).toBe(true);
    const bad = evaluateSlo(summary, { maxP95Ms: 100, minRps: 60, minDeliveryPct: 100 });
    expect(bad.ok).toBe(false);
    expect(bad.failures).toHaveLength(3);
  });
});
