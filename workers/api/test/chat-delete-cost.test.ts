// Deleting a room writes rows for every message it holds, at a fixed price (TASKS.md
// ^price-chat-deletes). That holds only while sending a message pays for its whole life.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const e = env as unknown as Env;
/** Of a price, what is kept after refunds and disputes (pricing/costs.yaml). */
const KEPT = 0.92;

describe("deleting a chat room", () => {
  it("is paid for by what its messages cost to send", async () => {
    type Cursor = { rowsWritten: number };
    const cursors: [string, Cursor][] = [];
    const proto = await runInDurableObject(e.ACCOUNT.get(e.ACCOUNT.idFromName("probe")) as unknown as DurableObjectStub, (_o, s) => Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => Cursor });
    const real = proto.exec;
    const a = await bootstrap("delcost", 5), n = 60;
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await SELF.fetch(`${BASE}/v1/chat${path}`, { method, headers: auth(a.token, { "content-type": "application/json" }), ...(body ? { body: JSON.stringify(body) } : {}) });
      expect(r.status, `${method} ${path}`).toBeLessThan(300);
    };
    await call("POST", "/workspaces", {});
    await call("POST", "/delcost/channels", { name: "ops" });
    const balance = async () => (await accountStub(e, a.account_id).balance()).available;
    const before = await balance();
    let wrote = 0, deleted = 0;
    proto.exec = function (...x) { const c = real.apply(this, x); cursors.push([String(x[0]), c]); return c; };
    try {
      const take = () => cursors.splice(0).reduce((t, [q, c]) => (/^\s*(CREATE|ALTER|DROP)/.test(q) ? t : t + c.rowsWritten), 0);
      for (let i = 0; i < n; i++) await call("POST", "/delcost/channels/ops/messages", { message: `hello ${i}` });
      await new Promise((r) => setTimeout(r, 300));
      wrote = take();
      await call("DELETE", "/delcost/channels/ops");
      deleted = take();
    } finally { proto.exec = real; }
    const kept = (before - (await balance())) * KEPT;
    expect(deleted / n).toBeGreaterThan(5);
    // About 1 µ$ a row, and 3 µ$ a message for the rest (Worker, queue, journal).
    expect(kept / (wrote + deleted + 3 * n)).toBeGreaterThan(1.15);
  });
});
