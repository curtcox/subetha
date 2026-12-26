// A stand-in for tally (../tally, the ledger that keeps subetha.us users' money) in the e2e tests,
// like mock-dba.mjs: the service routes the relay's meter calls (leases, settlements, account
// views, credits) and the local-mode routes its dev bootstrap uses, with tally's rules for
// granting a lease. workers/api/test/fake-tally.ts is the in-process twin the Vitest suite uses.
// Test-only route:
//   GET /__holds?account=<acct>  -> { held_microdollars, balance_microdollars, revenue_microdollars }
import { createServer } from "node:http";

export const E2E_TALLY_KEY = "tly_subetha_e2e";
const LEASE_TTL = 30 * 86_400_000;
const POLICY = { settle_count: 1000, settle_amount_microdollars: 1_000_000, settle_max_age_ms: 7 * 86_400_000 };

/** @param {number} port */
export function startMockTally(port) {
  /** @typedef {Map<string, number>} Balances microdollars by account */
  /** @type {Balances} */
  const holds = new Map();
  /** @type {Balances} */
  const users = new Map();
  /** @type {Map<string, { leased: number, expires_at: number }>} */
  const leases = new Map();
  /** @type {Map<string, object>} what each idempotency key was answered */
  const results = new Map();
  let revenue = 0;
  /** @param {string} a */
  const lease = (a) => leases.get(a) ?? { leased: 0, expires_at: 0 };
  /** @param {string} a */
  const view = (a) => ({ account: a, held_microdollars: holds.get(a) ?? 0, leased_microdollars: lease(a).leased, lease_expires_at: lease(a).expires_at || null, withdrawal_pending: false, policy: POLICY, topups_12mo_microdollars: 0 });
  /** @param {string} a @param {number} want */
  const grant = (a, want) => {
    const hold = holds.get(a) ?? 0;
    leases.set(a, { leased: Math.min(Math.max(lease(a).leased, Math.min(want, hold)), hold), expires_at: Date.now() + LEASE_TTL });
  };
  /** @param {Balances} m @param {string} a @param {number} n */
  const add = (m, a, n) => m.set(a, (m.get(a) ?? 0) + n);

  /** @param {string | undefined} method @param {string} path @param {string} auth @param {string | string[]} key @param {any} body @returns {[number, object | undefined]} */
  const handle = (method, path, auth, key, body) => {
    const local = /^LocalDev (.+)$/.exec(auth)?.[1];
    if (local) {
      const k = `${local}:${key}`;
      if (results.has(k)) return [200, results.get(k)];
      if (path === "/v1/dev/topups") add(users, local, body.credit_microdollars);
      else if (path === "/v1/allowances/subetha") {
        if ((users.get(local) ?? 0) < body.amount_microdollars) return [402, { error: "Insufficient balance", code: "insufficient_balance" }];
        add(users, local, -body.amount_microdollars); add(holds, local, body.amount_microdollars);
      } else return [404, { error: "Not found", code: "not_found" }];
      results.set(k, { ok: true });
      return [200, { ok: true }];
    }
    if (auth !== `Service ${E2E_TALLY_KEY}`) return [401, { error: "Invalid service key", code: "invalid_auth" }];
    const viewed = /^\/v1\/service\/accounts\/([^/]+)$/.exec(path);
    if (method === "GET" && viewed) return [200, view(decodeURIComponent(viewed[1] ?? ""))];
    if (path === "/v1/service/leases") { grant(body.account, body.want_microdollars); return [200, view(body.account)]; }
    if (path === "/v1/service/credits") {
      const k = `credit:${key}`;
      if (results.has(k)) return [200, results.get(k)];
      if (body.spend_only && body.into !== "allowance") return [400, { error: "Spend-only credit goes into the allowance", code: "invalid_request" }];
      if (revenue < body.amount_microdollars) return [409, { error: "Revenue cannot go negative", code: "insufficient_revenue" }];
      revenue -= body.amount_microdollars;
      add(body.into === "allowance" ? holds : users, body.account, body.amount_microdollars);
      const r = { ok: true, account: body.account, credited_microdollars: body.amount_microdollars };
      results.set(k, r);
      return [200, r];
    }
    if (path === "/v1/service/settlements") {
      return [200, { results: body.items.map((/** @type {{ settlement_id: string, account: string, amount_microdollars: number, lease_want_microdollars?: number }} */ item) => {
        if (results.has(item.settlement_id)) return results.get(item.settlement_id);
        const accepted = Math.min(item.amount_microdollars, lease(item.account).leased, holds.get(item.account) ?? 0);
        add(holds, item.account, -accepted);
        leases.set(item.account, { ...lease(item.account), leased: lease(item.account).leased - accepted });
        revenue += accepted;
        grant(item.account, item.lease_want_microdollars ?? 0);
        const r = { status: 200, accepted_microdollars: accepted, rejected_microdollars: item.amount_microdollars - accepted, ...view(item.account) };
        results.set(item.settlement_id, r);
        return r;
      }) }];
    }
    return [404, { error: "Not found", code: "not_found" }];
  };

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);
      let status, out;
      if (url.pathname === "/__holds") {
        const a = url.searchParams.get("account") ?? "";
        [status, out] = [200, { held_microdollars: holds.get(a) ?? 0, balance_microdollars: users.get(a) ?? 0, revenue_microdollars: revenue }];
      } else {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { /* empty body */ }
        [status, out] = handle(req.method, url.pathname, req.headers.authorization ?? "", req.headers["idempotency-key"] ?? "", body);
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  server.listen(port);
  return server;
}
