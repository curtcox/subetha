// The owner's publishes are paid from the topic's lease when messages come together, so each one
// doesn't cost its own set of ledger rows (TASKS.md ^ledger-write-costs).
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { testTally } from "./fake-tally.ts";
import { auth, balance, BASE, bootstrap, publish, price } from "./helpers.ts";

const e = env as unknown as Env;
const topicOf = (t: string) => e.TOPIC.get(e.TOPIC.idFromName(t));
const flush = (t: string) => topicOf(t).flushLeases();
const entries = (id: string) => accountStub(e, id).entries(0, 1000);
const kinds = async (id: string) => {
  const all = await entries(id);
  return { pubs: all.filter((x) => x.ref.startsWith("pub:") && x.kind === "charge").length, leases: all.filter((x) => x.kind === "lease").length };
};
const alarmIn = (t: string) => runInDurableObject(topicOf(t), async (_o, st) => ((await st.storage.getAlarm()) ?? Infinity) - Date.now());

describe("batched publishes", () => {
  it("charges the first few messages directly and the rest of a run from one lease, at the same price", async () => {
    const a = await bootstrap("batch1", 1), t = "@batch1/x";
    const start = await balance(a.token);
    expect((await publish(t, "one", auth(a.token))).status).toBe(200);
    expect(await kinds(a.account_id)).toEqual({ pubs: 1, leases: 0 });
    await flush(t);
    const each = start - (await balance(a.token));
    expect(each).toBe(price("publish"));

    for (let i = 0; i < 10; i++) {
      const r = await publish(t, `m${i}`, auth(a.token));
      expect(r.status).toBe(200);
      expect(Number(r.headers.get("x-cost-micros"))).toBe(each);
    }
    expect(await kinds(a.account_id)).toEqual({ pubs: 4, leases: 1 });
    await flush(t);
    const spent = start - (await balance(a.token));
    // Retention is metered in nano-dollars, so it may add a whole µ$ on top of the publishes.
    expect(spent).toBeGreaterThanOrEqual(11 * each);
    expect(spent).toBeLessThanOrEqual(11 * each + 1);
    const back = (await entries(a.account_id)).find((x) => x.kind === "lease_return")!;
    expect(back.meta).toBe(`pub=${7 * each} n=7 topic=${t}`);
    const u = (await (await SELF.fetch(`${BASE}/v1/usage?days=1`, { headers: auth(a.token) })).json()) as { totals: Record<string, number>; pending_micros: number };
    expect(u.totals.publish).toBe(11 * each);
    expect(u.pending_micros).toBe(0);
  });

  it("never spends more than the account has, and says the balance is short", async () => {
    const a = await bootstrap("batch2", 1), t = "@batch2/x";
    testTally.setHold(`local_${a.account_id}`, 8 * price("publish"));
    const start = await balance(a.token);
    let ok = 0, refused: Response | null = null;
    for (let i = 0; i < 20 && !refused; i++) { const r = await publish(t, `m${i}`, auth(a.token)); if (r.status === 200) ok++; else refused = r; }
    expect(refused?.status).toBe(402);
    expect(await refused!.json()).toMatchObject({ error: "insufficient_balance" });
    await flush(t);
    const left = await balance(a.token);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(ok).toBeGreaterThan(1);
    expect(ok).toBe(Math.floor((start - left) / price("publish")));
  });

  it("holds a capped token to its cap across batched publishes", async () => {
    const a = await bootstrap("batch3", 1), t = "@batch3/x";
    const made = await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: { ...auth(a.token), "content-type": "application/json" }, body: JSON.stringify({ name: "capped", scopes: ["publish"], daily_cap_usd: (6 * price("publish") + 4) / 1e6 }) });
    const token = ((await made.json()) as { token: string }).token;
    const codes: number[] = [];
    for (let i = 0; i < 10; i++) codes.push((await publish(t, `m${i}`, auth(token))).status);
    expect(codes.filter((c) => c === 200).length).toBe(5); // each counts 1 µ$ of retention too, so a sixth goes over
    expect(codes.at(-1)).not.toBe(200);
  });

  it("stops at once when the account is paused", async () => {
    const a = await bootstrap("batch4", 1), t = "@batch4/x";
    for (let i = 0; i < 5; i++) await publish(t, `a${i}`, auth(a.token));
    expect((await kinds(a.account_id)).leases).toBe(1);
    await accountStub(e, a.account_id).setControls({ paused: true, dailyCapMicros: null });
    await topicOf(t).setAccountPaused(true);
    expect((await publish(t, "c", auth(a.token))).status).toBe(403);
    expect((await balance(a.token))).toBeGreaterThan(0);
  });
});

describe("the topic alarm", () => {
  it("runs each minute only while a lease or connection needs it, then waits for the next expiry", async () => {
    const a = await bootstrap("batch5", 1), t = "@batch5/x";
    for (let i = 0; i < 5; i++) await publish(t, `a${i}`, auth(a.token));
    await runDurableObjectAlarm(topicOf(t));
    expect(await alarmIn(t)).toBeLessThanOrEqual(60_000);
    expect((await entries(a.account_id)).filter((x) => x.kind === "lease_return")).toHaveLength(0); // not idle yet
    await runInDurableObject(topicOf(t), async (o) => { for (const l of (o as unknown as { leases: { at: number }[] }).leases) l.at -= 61_000; });
    await runDurableObjectAlarm(topicOf(t));
    expect((await entries(a.account_id)).filter((x) => x.kind === "lease_return")).toHaveLength(1);
    expect(await alarmIn(t)).toBeGreaterThan(11 * 3_600_000); // the 12-hour default retention
    // A new message brings it forward again, so its lease comes back within about a minute.
    await publish(t, "c", auth(a.token));
    expect(await alarmIn(t)).toBeLessThanOrEqual(60_000);
  });

  it("still removes each message when it expires", async () => {
    const a = await bootstrap("batch6", 1), t = "@batch6/x";
    await publish(t, "a", auth(a.token));
    await runInDurableObject(topicOf(t), async (_o, st) => { st.storage.sql.exec("UPDATE messages SET expires = ?", Math.floor(Date.now() / 1000) - 5); });
    await runDurableObjectAlarm(topicOf(t));
    expect(await runInDurableObject(topicOf(t), async (_o, st) => st.storage.sql.exec("SELECT COUNT(*) AS n FROM messages").one().n)).toBe(0);
  });
});
