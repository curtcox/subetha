// What a sample's result is wherever it runs: against the Worker in CI (workers/api/test/samples.test.ts)
// and a real deployment nightly (live/live.test.ts). `expect` is the caller's, so it is its own vitest's.
import type { ExpectStatic } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const CHECKS: Record<string, (result: any, expect: ExpectStatic) => void> = {
  publish(m, expect) {
    expect(m.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(m.priority).toBe(4);
    expect(m.tags).toEqual(["backup", "white_check_mark"]);
  },
  "publish-fetch"({ msg, cost }, expect) {
    expect(msg.priority).toBe(4);
    expect(msg.tags).toEqual(["door", "warning"]);
    expect(cost).toBeGreaterThan(0);
  },
  subscribe(m, expect) {
    expect(m.message).toBe("hello, subscriber");
  },
  "dry-run"(est, expect) {
    expect(est.dry_run).toBe(true);
    expect(est.estimate_usd_micros).toBeGreaterThan(0);
  },
  idempotency({ a, b }, expect) {
    expect(b.id).toBe(a.id);
  },
  signed(r, expect) {
    expect(r.valid).toBe(true);
    expect(r.sent.sender).toBe(r.deviceId);
  },
  e2ee({ plain, wire }, expect) {
    expect(plain.message).toBe("The door code is 4721");
    expect(plain.title).toBe("Secret");
    expect(wire.enc?.alg).toBe("xchacha20poly1305");
    expect(wire.title).toBeUndefined();
    expect(wire.message).not.toContain("4721");
  },
  poll(msgs, expect) {
    expect(msgs.map((m: { message: string }) => m.message)).toEqual(["disk 91% full"]);
  },
  "topic-policy"(r, expect) {
    expect(r.status).toBe(200);
  },
};
