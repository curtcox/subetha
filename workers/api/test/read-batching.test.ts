// Reads the owner pays for are charged directly when they come alone, and from the topic's lease in
// a run, so a poll doesn't cost a lease's rows (TASKS.md ^charge-lone-poll).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { TopicDO } from "../src/durable/topic.ts";
import { topicSpend } from "../src/durable/topic/money.ts";
import type { Env } from "../src/types.ts";
import { auth, balance, BASE, bootstrap, price, publish } from "./helpers.ts";

const e = env as unknown as Env;
const topicOf = (t: string) => e.TOPIC.get(e.TOPIC.idFromName(t));
const poll = (t: string, token: string) => SELF.fetch(`${BASE}/${t}/json?poll=1&since=all`, { headers: auth(token) });
const one = () => price("api_request") + price("deliver_live");
const kinds = async (id: string) => {
  const all = await accountStub(e, id).entries(0, 1000);
  return { direct: all.filter((x) => x.ref.startsWith("live:") && x.kind === "charge").length, leases: all.filter((x) => x.kind === "lease").length };
};
const setPolicy = (t: string, token: string, policy: object) => SELF.fetch(`${BASE}/v1/topics/${t}`, { method: "PUT", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ policy }) });

describe("polls", () => {
  it("charges a lone poll directly, and the rest of a run from one lease, at the same price", async () => {
    const a = await bootstrap("pollrun", 1), t = "@pollrun/x";
    await publish(t, "hi", auth(a.token));
    const start = await balance(a.token);
    expect((await poll(t, a.token)).status).toBe(200);
    expect(await kinds(a.account_id)).toEqual({ direct: 1, leases: 0 });
    expect(start - (await balance(a.token))).toBe(one());
    for (let i = 0; i < 9; i++) expect((await poll(t, a.token)).status).toBe(200);
    expect(await kinds(a.account_id)).toEqual({ direct: 4, leases: 1 });
    await topicOf(t).flushLeases();
    expect(start - (await balance(a.token))).toBe(10 * one());
    const u = (await (await SELF.fetch(`${BASE}/v1/usage?days=1`, { headers: auth(a.token) })).json()) as { totals: Record<string, number>; live_by_topic: { topic: string; micros: number }[] };
    expect(u.totals.live).toBe(10 * one());
    expect(u.live_by_topic).toEqual([{ topic: t, micros: 10 * one() }]);
  });

  it("refuses a poll the balance can't cover, and charges nothing", async () => {
    const a = await bootstrap("pollbroke", 1), t = "@pollbroke/x";
    await publish(t, "hi", auth(a.token));
    const { testTally } = await import("./fake-tally.ts");
    testTally.setHold(`local_${a.account_id}`, 0);
    const left = await balance(a.token);
    if (left) await accountStub(e, a.account_id).charge(left, "pub:all", null, {} as never);
    expect((await poll(t, a.token)).status).toBe(402);
    expect(await kinds(a.account_id)).toEqual({ direct: 0, leases: 0 });
  });

  it("holds reads and publishes together to the topic's daily cap", async () => {
    const a = await bootstrap("pollcap", 1), t = "@pollcap/x";
    await publish(t, "hi", auth(a.token));
    const spent = () => runInDurableObject(topicOf(t), (o) => topicSpend(o as unknown as TopicDO));
    const before = (await spent()).today;
    expect(before).toBeGreaterThanOrEqual(price("publish"));
    expect((await setPolicy(t, a.token, { daily_cap_micros: before + 2 * one() })).status).toBe(200);
    expect((await poll(t, a.token)).status).toBe(200);
    expect((await poll(t, a.token)).status).toBe(200);
    expect((await spent()).today).toBe(before + 2 * one());
    expect((await poll(t, a.token)).status).not.toBe(200);
    expect((await spent()).today).toBe(before + 2 * one()); // the refused one isn't counted
  });

  it("carries on from the separate day and month counts kept before, and starts again each day", async () => {
    const a = await bootstrap("pollold", 1), t = "@pollold/x";
    await publish(t, "hi", auth(a.token));
    const day = new Date().toISOString().slice(0, 10);
    const read = (o: unknown) => topicSpend(o as TopicDO);
    await runInDurableObject(topicOf(t), (o, st) => {
      const sql = st.storage.sql;
      sql.exec("DELETE FROM kv WHERE k = 'topic_spend'");
      sql.exec("INSERT INTO kv (k, v) VALUES (?, '70'), (?, '900')", `topic_spend:${day}`, `topic_spend_month:${day.slice(0, 7)}`);
      expect(read(o)).toMatchObject({ today: 70, thisMonth: 900 });
    });
    await poll(t, a.token);
    await runInDurableObject(topicOf(t), (o, st) => {
      expect(read(o)).toMatchObject({ today: 70 + one(), thisMonth: 900 + one() });
      st.storage.sql.exec("UPDATE kv SET v = json_set(v, '$.day', '2020-01-01') WHERE k = 'topic_spend'");
      expect(read(o)).toMatchObject({ today: 0, thisMonth: 900 + one() });
    });
  });
});
