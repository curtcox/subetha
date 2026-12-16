// Verifies that the six remaining per-call SKUs stay within the DO and D1 ledger rows counted
// in pricing/costs.yaml (TASKS.md ^semantic-email-ledger-writes).
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { accountStub } from "../src/durable/account.ts";
import { searchStub } from "../src/durable/search.ts";
import { processJob } from "../src/delivery/consumer.ts";
import { app } from "../src/app.ts";
import { forgetOperatorPolicy } from "../src/chat/policy.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

const E = env as unknown as Env;
const PRICES = prices as unknown as PriceTable;
const poke = runInDurableObject as unknown as (stub: unknown, fn: (o: { env: Env }) => void) => Promise<void>;

async function measureDoRows<T>(fn: () => Promise<T>): Promise<{ result: T; doRows: number }> {
  type Cursor = { rowsWritten: number };
  const cursors: [string, Cursor][] = [];
  const proto = await runInDurableObject(
    E.ACCOUNT.get(E.ACCOUNT.idFromName("probe-rem")) as unknown as DurableObjectStub,
    (_o, s) => Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => Cursor },
  );
  const real = proto.exec;
  proto.exec = function (...x) {
    const c = real.apply(this, x);
    cursors.push([String(x[0]), c]);
    return c;
  };
  let result: T;
  try {
    result = await fn();
  } finally {
    proto.exec = real;
  }
  const doRows = cursors.reduce((n, [q, c]) => (/^\s*(CREATE|ALTER|DROP)/.test(q) ? n : n + c.rowsWritten), 0);
  return { result, doRows };
}

const entryCount = async (accountId: string) => (await accountStub(E, accountId).entries(0, 1000)).length;
const countedDo = (sku: string) => Math.round((PRICES.skus[sku]!.components_nanos.do_rows_written ?? 0) / 1000);
const countedD1 = (sku: string) => Math.round((PRICES.skus[sku]!.components_nanos.d1_rows_written ?? 0) / 1000);

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
  delete (E as any).AI;
  forgetOperatorPolicy();
});

describe("ledger writes for semantic search, email, link previews and thumbnails", () => {
  it("stays within the DO and D1 rows counted in costs.yaml for all six SKUs", async () => {
    // 1 & 2. chat_semantic_index (1-message batch) and chat_semantic_query
    {
      const owner = await bootstrap("rsem", 5);
      await SELF.fetch(`${BASE}/v1/chat/workspaces`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: "{}" });
      const ai = { run: async (_: string, input: { text: string[] }) => ({ data: input.text.map(() => [1, 0.5, 0.2, 0.1]) }) };
      await poke(searchStub(E, "rsem"), (o) => { o.env.AI = ai; });
      await poke(E.WORKSPACE.get(E.WORKSPACE.idFromName("rsem")), (o) => { o.env.AI = ai; });
      await SELF.fetch(`${BASE}/v1/chat/rsem`, { method: "PATCH", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ semantic_search: true }) });
      await SELF.fetch(`${BASE}/v1/chat/rsem/channels/general/messages`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ message: "warmup msg" }) });
      await vi.waitFor(async () => expect((await searchStub(E, "rsem").stats()).docs).toBe(1));
      await runDurableObjectAlarm(searchStub(E, "rsem") as any);
      await SELF.fetch(`${BASE}/v1/chat/rsem/search?q=warmup&sort=semantic`, { headers: auth(owner.token) });

      await SELF.fetch(`${BASE}/v1/chat/rsem/channels/general/messages`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ message: "server outage alert" }) });
      await vi.waitFor(async () => expect((await searchStub(E, "rsem").stats()).docs).toBe(2));
      const j0 = await entryCount(owner.account_id);
      const idx = await measureDoRows(() => runDurableObjectAlarm(searchStub(E, "rsem") as any));
      const idxEntries = (await entryCount(owner.account_id)) - j0;
      // Measured 12 DO SQL rows in alarm + 1 tally meter KV + 1 vec_todo insert + 1 available KV <= 16 counted
      expect(idx.doRows + 2).toBeLessThanOrEqual(countedDo("chat_semantic_index"));
      expect(idxEntries * 2).toBe(countedD1("chat_semantic_index"));

      const jq0 = await entryCount(owner.account_id);
      const q = await measureDoRows(async () => {
        const r = await SELF.fetch(`${BASE}/v1/chat/rsem/search?q=server+outage&sort=semantic`, { headers: auth(owner.token) });
        expect(r.status).toBe(200);
      });
      const qEntries = (await entryCount(owner.account_id)) - jq0;
      // Route charges 1 api_request (4 DO SQL rows, 1 entry) + chat_semantic_query (10 DO SQL rows, 2 entries)
      expect(q.doRows - 4 + 1).toBeLessThanOrEqual(countedDo("chat_semantic_query"));
      expect((qEntries - 1) * 2).toBe(countedD1("chat_semantic_query"));
    }

    // 3. deliver_email (reserve + processJob)
    {
      const a = await bootstrap("remail", 5);
      await publish("@remail/t", "warmup", auth(a.token));
      const acct = accountStub(E, a.account_id);
      await acct.charge(1, "warm:1", null, {});
      await E.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, verified_at, created_at) VALUES (?, ?, 'email', 'u@example.com', ?, ?)")
        .bind("end_remail", a.account_id, Date.now(), Date.now()).run();
      await E.DB.prepare("INSERT INTO subscriptions (id, topic, endpoint_id, created_at) VALUES (?, ?, ?, ?)")
        .bind("sub_remail", "@remail/t", "end_remail", Date.now()).run();
      globalThis.fetch = (async () => new Response(JSON.stringify({ id: "re_1" }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
      const envEmail = { ...E, RESEND_API_KEY: "re_test", RESEND_FROM: "subetha@subetha.us" } as Env;
      const ref = "del:remail:1";
      const j0 = await entryCount(a.account_id);
      const del = await measureDoRows(async () => {
        expect((await acct.reserve(281, ref, null, {}, null, "sku=deliver_email")).ok).toBe(true);
        const job: DeliveryJob = {
          topic: "@remail/t", owner: a.account_id, sku: "deliver_email", mode: "all", attempt: 0,
          message: { id: "01J00000000000000000000001", time: Math.floor(Date.now() / 1000), event: "message", topic: "@remail/t", message: "hi" },
          sub: { id: "sub_remail", endpoint: "end_remail", transport: "email", after_s: 0 },
          reservation: { ref, micros: 281 },
        };
        expect(await processJob(job, envEmail)).toBe("delivered");
      });
      const delEntries = (await entryCount(a.account_id)) - j0;
      expect(del.doRows + 1).toBeLessThanOrEqual(countedDo("deliver_email"));
      expect(delEntries * 2).toBe(countedD1("deliver_email"));
      globalThis.fetch = origFetch;
    }

    // 4. inbound_email (once-only charge)
    {
      const a = await bootstrap("rinmail", 5);
      const acct = accountStub(E, a.account_id);
      await acct.charge(1, "inmail:warm", null, {}, true, "sku=inbound_email");
      const j0 = await entryCount(a.account_id);
      const inm = await measureDoRows(async () => {
        expect((await acct.charge(26, "inmail:r1", null, {}, true, "sku=inbound_email")).ok).toBe(true);
      });
      const inmEntries = (await entryCount(a.account_id)) - j0;
      expect(inm.doRows + 1).toBeLessThanOrEqual(countedDo("inbound_email"));
      expect(inmEntries * 2).toBe(countedD1("inbound_email"));
    }

    // 5. chat_link_preview (unfurl cache miss minus cache hit)
    {
      const owner = await bootstrap("runfurl", 5);
      const envUnf = { ...E, CHAT_LINK_UNFURL: "on" } as Env;
      forgetOperatorPolicy();
      await poke(E.WORKSPACE.get(E.WORKSPACE.idFromName("runfurl")), (o) => { o.env.CHAT_LINK_UNFURL = "on"; });
      await SELF.fetch(`${BASE}/v1/chat/workspaces`, { method: "POST", headers: auth(owner.token, { "content-type": "application/json" }), body: "{}" });
      await SELF.fetch(`${BASE}/v1/chat/runfurl/policy`, { method: "PUT", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ mechanisms: { link_unfurl: "allow" } }) });
      await SELF.fetch(`${BASE}/v1/chat/runfurl/me/policy`, { method: "PUT", headers: auth(owner.token, { "content-type": "application/json" }), body: JSON.stringify({ mechanisms: { link_unfurl: "allow" } }) });
      globalThis.fetch = (async () => new Response("<html><head><title>Example</title></head><body>hi</body></html>", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
      const runReq = (u: string) => app.fetch(new Request(`${BASE}${u}`, { headers: auth(owner.token) }), envUnf);
      expect((await runReq(`/v1/chat/runfurl/unfurl?url=${encodeURIComponent("https://example.com/warm")}`)).status).toBe(200);
      const j0 = await entryCount(owner.account_id);
      const miss = await measureDoRows(async () => { expect((await runReq(`/v1/chat/runfurl/unfurl?url=${encodeURIComponent("https://example.com/miss1")}`)).status).toBe(200); });
      const missEntries = (await entryCount(owner.account_id)) - j0;
      const j1 = await entryCount(owner.account_id);
      const hit = await measureDoRows(async () => { expect((await runReq(`/v1/chat/runfurl/unfurl?url=${encodeURIComponent("https://example.com/miss1")}`)).status).toBe(200); });
      const hitEntries = (await entryCount(owner.account_id)) - j1;
      expect(miss.doRows - hit.doRows + 1).toBeLessThanOrEqual(countedDo("chat_link_preview"));
      expect((missEntries - hitEntries) * 2).toBe(countedD1("chat_link_preview"));
      globalThis.fetch = origFetch;
    }

    // 6. chat_thumbnail (reserve + settle)
    {
      const a = await bootstrap("rthumb", 5);
      const acct = accountStub(E, a.account_id);
      await acct.charge(1, "warm:1", null, {});
      const j0 = await entryCount(a.account_id);
      const th = await measureDoRows(async () => {
        expect((await acct.reserve(1093, "thumb:f1:320:1", null, {}, null, "sku=chat_thumbnail")).ok).toBe(true);
        await acct.settle("thumb:f1:320:1", 1093);
      });
      const thEntries = (await entryCount(a.account_id)) - j0;
      expect(th.doRows + 1).toBeLessThanOrEqual(countedDo("chat_thumbnail"));
      expect(thEntries * 2).toBe(countedD1("chat_thumbnail"));
    }
  });
});
