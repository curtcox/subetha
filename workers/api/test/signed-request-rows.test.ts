// What a signed request writes besides its charge, and that replays stay refused (TASKS.md ^device-signed-rows).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { ReplayGuard } from "../src/durable/replay.ts";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { deviceKeyFromSeed } from "@subetha/sdk/protocol";
import { SubEtha } from "@subetha/sdk";
import { dbaDevice, dbaFetch, enrollDevice, linkDba } from "./dba.ts";
import { BASE, bootstrap } from "./helpers.ts";

const e = env as unknown as Env;
const within = <T>(name: string, fn: (s: DurableObjectState, o: unknown) => T | Promise<T>) => runInDurableObject(e.ACCOUNT.get(e.ACCOUNT.idFromName(name)) as unknown as DurableObjectStub, (o, s) => fn(s, o));
/** Rows written while `fn` runs. */
const written = async (s: DurableObjectState, fn: () => unknown) => {
  const proto = Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => { rowsWritten: number } };
  const real = proto.exec, cursors: { rowsWritten: number }[] = [];
  proto.exec = function (...x) { const c = real.apply(this, x); cursors.push(c); return c; };
  try { await fn(); } finally { proto.exec = real; }
  return cursors.reduce((n, c) => n + c.rowsWritten, 0);
};
const MIN = 60_000, T = 1_800_000_000_000;

describe("replay guard", () => {
  it("refuses a key until it expires, also after a restart", () => within("replay1", (s) => {
    const g = new ReplayGuard(s.storage);
    expect(g.claim("a", 10 * MIN, T)).toBe(true);
    expect(g.claim("b", 4 * MIN, T + 1)).toBe(true);
    expect(g.claim("a", 10 * MIN, T + 2)).toBe(false);
    const restarted = new ReplayGuard(s.storage);
    expect(restarted.claim("b", 4 * MIN, T + 4 * MIN)).toBe(false);
    expect(restarted.claim("a", 10 * MIN, T + 10 * MIN)).toBe(false);
    expect(restarted.claim("a", 10 * MIN, T + 10 * MIN + 1)).toBe(true);
  }));

  it("keeps every live key across many rows, then reuses the rows", () => within("replay2", (s) => {
    const g = new ReplayGuard(s.storage), rows = () => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM nonce_chunks").one().n;
    for (let i = 0; i < 300; i++) expect(g.claim(`k${i}`, 10 * MIN, T + i)).toBe(true);
    const again = new ReplayGuard(s.storage);
    for (let i = 0; i < 300; i++) expect(g.claim(`k${i}`, 10 * MIN, T + 300) || again.claim(`k${i}`, 10 * MIN, T + 300), `k${i}`).toBe(false);
    const peak = rows();
    expect(peak).toBe(5);
    for (let i = 0; i < 300; i++) expect(again.claim(`n${i}`, 10 * MIN, T + 20 * MIN + i)).toBe(true);
    for (let i = 0; i < 300; i++) expect(new ReplayGuard(s.storage).claim(`n${i}`, 10 * MIN, T + 21 * MIN), `n${i}`).toBe(false);
    expect(rows()).toBe(peak);
  }));

  it("still refuses keys claimed before they shared rows", () => within("replay3", (s) => {
    s.storage.sql.exec("CREATE TABLE nonces (k TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
    for (let i = 0; i < 100; i++) s.storage.sql.exec("INSERT INTO nonces (k, exp) VALUES (?, ?)", `o${i}`, T + MIN);
    s.storage.sql.exec("INSERT INTO nonces (k, exp) VALUES ('gone', ?)", T - 1);
    const g = new ReplayGuard(s.storage);
    expect(g.claim("gone", MIN, T)).toBe(true);
    const restarted = new ReplayGuard(s.storage);
    for (let i = 0; i < 100; i++) expect(restarted.claim(`o${i}`, MIN, T + MIN), `o${i}`).toBe(false);
  }));

  it("writes one row per claim", () => within("replay4", async (s) => {
    const g = new ReplayGuard(s.storage);
    g.claim("first", MIN, T);
    expect(await written(s, () => g.claim("x", MIN, T + 1))).toBe(1);
    expect(await written(s, () => g.claim("y", MIN, T + 5 * MIN))).toBe(1);
    expect(await written(s, () => g.claim("y", MIN, T + 5 * MIN))).toBe(0);
  }));
});

describe("ledger entries", () => {
  it("finds the usage window by sequence, over gaps and equal times", async () => {
    const a = await bootstrap("seqat", 1);
    await within(a.account_id, (s, o) => {
      const store = (o as { store: { seqAt(t: number): number } }).store, sql = s.storage.sql;
      sql.exec("DELETE FROM entries");
      expect(store.seqAt(5)).toBe(1);
      for (const [seq, time] of [[3, 10], [4, 10], [9, 20], [10, 30], [17, 30], [18, 40]]) sql.exec("INSERT INTO entries (seq, kind, amount, ref, time) VALUES (?, 'charge', -1, 'x', ?)", seq, time);
      for (let t = 0; t <= 45; t++) {
        const want = sql.exec<{ seq: number }>("SELECT seq FROM entries WHERE time >= ?", t).toArray().map((r) => r.seq);
        expect(sql.exec<{ seq: number }>("SELECT seq FROM entries WHERE seq >= ?", store.seqAt(t)).toArray().map((r) => r.seq), `time ${t}`).toEqual(want);
      }
    });
  });

  it("charges a signed request for at most the rows the price counts", async () => {
    const a = await bootstrap("signedrows", 1), acct = accountStub(e, a.account_id);
    await acct.claimNonce("sig:1", MIN);
    await acct.charge(10, "r:1", "dba:c", {});
    await within(a.account_id, async (s, o) => {
      const d = o as { claimNonce(k: string, t: number): Promise<boolean>; charge(...x: unknown[]): Promise<unknown> };
      // One for the signature, two for the entry, one each for the account's and credential's spend.
      expect(await written(s, async () => { await d.claimNonce("sig:2", MIN); await d.charge(10, "r:2", "dba:c", {}); })).toBe(5);
    });
  });
});

describe("last seen", () => {
  it("is written once an hour, and whenever the credential's terms changed, for both kinds of device", async () => {
    const a = await bootstrap("seenhour", 1), linked = await linkDba(a.account_id);
    const dba = await dbaDevice(linked), key = await deviceKeyFromSeed(new Uint8Array(32).fill(171));
    expect((await enrollDevice(a.account_id, key)).status).toBe(201);
    const client = new SubEtha({ baseUrl: BASE, fetch: SELF.fetch.bind(SELF) as typeof fetch, deviceKey: key, signRequests: true });
    const kinds: [string, () => Promise<unknown>][] = [[key.deviceId, () => client.request("GET", "/v1/keys")], [`dba:${dba.deviceId}`, async () => expect((await dbaFetch(dba, "/v1/whoami")).status).toBe(200)]];
    const set = (id: string, at: number) => e.DB.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").bind(at, id).run();
    const get = async (id: string) => (await e.DB.prepare("SELECT last_seen_at, dba_credential FROM devices WHERE id = ?").bind(id).first<{ last_seen_at: number; dba_credential: string | null }>())!;
    for (const [id, request] of kinds) {
      await request();
      const recent = Date.now() - 50 * MIN, old = Date.now() - 61 * MIN;
      await set(id, recent);
      await request();
      expect((await get(id)).last_seen_at, id).toBe(recent);
      await set(id, old);
      await request();
      await vi.waitFor(async () => expect((await get(id)).last_seen_at, id).toBeGreaterThan(old));
    }
    // A new credential for the same device is recorded at once: its revocation is checked from here.
    const renewed = await dbaDevice(linked, { deviceId: dba.deviceId });
    expect((await dbaFetch(renewed, "/v1/whoami")).status).toBe(200);
    expect((await get(`dba:${dba.deviceId}`)).dba_credential).toBe(renewed.credentialId);
  });
});
