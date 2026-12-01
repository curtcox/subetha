// Cross-site API conventions (device-based-auth spec/conventions.md, B11 J8).
import { env, SELF } from "cloudflare:test";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { describe, expect, it } from "vitest";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

describe("J8 conventions", () => {
  it("quotes a publish with ?dry_run=1 as well as X-Dry-Run", async () => {
    const a = await bootstrap("convdry", 1);
    await publish("@convdry/x", "first", auth(a.token));
    for (const r of [await SELF.fetch(`${BASE}/@convdry/x?dry_run=1`, { method: "POST", body: "hi", headers: auth(a.token) }), await publish("@convdry/x", "hi", auth(a.token, { "x-dry-run": "1" }))]) {
      expect(r.status).toBe(200);
      const body = await r.json() as { dry_run: boolean; operation: string; price_microdollars: number; estimate_usd_micros: number };
      expect(body).toMatchObject({ dry_run: true, operation: "publish" });
      expect(body.price_microdollars).toBe(body.estimate_usd_micros);
      expect(Number.isSafeInteger(body.price_microdollars)).toBe(true);
    }
  });

  it("refuses an unfunded request with 402, the required price and the deposit link", async () => {
    const a = await bootstrap("convbroke", 0);
    const r = await publish("@convbroke/x", "hi", auth(a.token));
    expect(r.status).toBe(402);
    const body = await r.json() as { error: string; required_microdollars?: number; links?: { deposit: string } };
    expect(body.links?.deposit).toMatch(/\/console\/#tab=billing$/);
    expect(Number.isSafeInteger(body.required_microdollars)).toBe(true);
  });

  it("says what a topic owner's balance must cover when a read is refused", async () => {
    const a = await bootstrap("convowner", 1);
    await publish("@convowner/x", "first", auth(a.token));
    const owner = accountStub(env as unknown as Env, a.account_id);
    await owner.adjust(-(await owner.balance()).available, "test:drain", "test");
    const r = await SELF.fetch(`${BASE}/@convowner/x/json?poll=1`, { headers: auth(a.token) });
    expect(r.status).toBe(402);
    const body = await r.json() as { payer?: string; required_microdollars?: number; links?: { deposit: string } };
    expect(body.payer).toBe("topic_owner");
    expect(body.required_microdollars).toBeGreaterThan(0);
    expect(body.links?.deposit).toBeTruthy();
  });

  it("pages the ledger with cursor and next_cursor, keeping after= as an alias", async () => {
    const a = await bootstrap("convpage", 1);
    for (let i = 0; i < 3; i++) await publish("@convpage/x", `m${i}`, auth(a.token));
    const page = async (q: string) => (await (await SELF.fetch(`${BASE}/v1/ledger?${q}`, { headers: auth(a.token) })).json()) as { entries: { seq: number }[]; next_cursor: string | null };
    const first = await page("limit=2");
    expect(first.entries).toHaveLength(2);
    expect(first.next_cursor).toBe(String(first.entries[1]!.seq));
    const second = await page(`limit=2&cursor=${first.next_cursor}`);
    expect(second.entries[0]!.seq).toBeGreaterThan(first.entries[1]!.seq);
    expect((await page(`limit=2&after=${first.next_cursor}`)).entries).toEqual(second.entries);
    expect((await page("limit=1000")).next_cursor).toBeNull();
  });
});
