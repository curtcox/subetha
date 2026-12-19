// Tests run subetha against this in-memory tally (the ledger that holds users' money since subetha
// moved onto it; ../tally). Adapted from hashbin.org's test-utils/fake-tally.js: the service routes
// subetha calls (leases, settlements, account views, credits) with tally's rules for granting a
// lease, and the local-mode routes `npm run dev:local` of tally answers. The real ledger is tested
// in ../tally; this only has to behave the same at the boundary.
const DAY = 86_400_000;
const LEASE_TTL = 30 * DAY;
export const TEST_KEY = "tly_subetha_test";

type Lease = { leased: number; expires_at: number };

export function fakeTally({ now = () => Date.now(), policy = { settle_count: 1000, settle_amount_microdollars: 1_000_000, settle_max_age_ms: 7 * DAY } } = {}) {
  const holds = new Map<string, number>(), users = new Map<string, number>(), leases = new Map<string, Lease>();
  const topups = new Map<string, number>(), results = new Map<string, unknown>();
  const lease = (a: string) => leases.get(a) ?? { leased: 0, expires_at: 0 };
  const view = (a: string) => ({ account: a, held_microdollars: holds.get(a) ?? 0, leased_microdollars: lease(a).leased, lease_expires_at: lease(a).expires_at || null,
    withdrawal_pending: false, policy, ...((holds.get(a) ?? 0) > 0 ? { topups_12mo_microdollars: topups.get(a) ?? 0 } : {}) });
  const grant = (a: string, want: number) => {
    const hold = holds.get(a) ?? 0;
    leases.set(a, { leased: Math.min(Math.max(lease(a).leased, Math.min(want, hold)), hold), expires_at: now() + LEASE_TTL });
  };
  const tally = {
    calls: [] as string[], credits: [] as { account: string; amount_microdollars: number; reason: string; into?: string; spend_only?: boolean }[], revenue: 0, down: false,
    /** The user's tally balance outside any allowance (where service credits land). */
    balance: (a: string) => users.get(a) ?? 0,
    /** The user's subetha allowance (hold) in tally. */
    hold: (a: string) => holds.get(a) ?? 0,
    leased: (a: string) => lease(a).leased,
    /** Adds `amount` µ$ to `a`'s subetha allowance. */
    fund(a: string, amount: number) { holds.set(a, (holds.get(a) ?? 0) + amount); },
    /** Sets `a`'s subetha allowance outright (and caps its lease to it). */
    setHold(a: string, amount: number) { holds.set(a, amount); if (lease(a).leased > amount) leases.set(a, { ...lease(a), leased: amount }); },
    /** Sets the rolling 12-month top-ups tally reports for `a` (volume tiers, T13). */
    setTopups(a: string, amount: number) { topups.set(a, amount); },
    reset() { holds.clear(); users.clear(); leases.clear(); topups.clear(); results.clear(); tally.calls.length = 0; tally.credits.length = 0; tally.revenue = 0; tally.down = false; },
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      tally.calls.push(path);
      if (tally.down) throw new Error("tally unreachable");
      const local = /^LocalDev (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
      if (local) {
        const body = (await request.json()) as { credit_microdollars?: number; amount_microdollars?: number };
        const key = `${local}:${request.headers.get("Idempotency-Key")}`;
        if (results.has(key)) return Response.json(results.get(key));
        if (path === "/v1/dev/topups") {
          users.set(local, (users.get(local) ?? 0) + body.credit_microdollars!);
          topups.set(local, (topups.get(local) ?? 0) + body.credit_microdollars!);
        } else if (path === "/v1/allowances/subetha") {
          if ((users.get(local) ?? 0) < body.amount_microdollars!) return Response.json({ error: "Insufficient balance", code: "insufficient_balance" }, { status: 402 });
          users.set(local, users.get(local)! - body.amount_microdollars!);
          holds.set(local, (holds.get(local) ?? 0) + body.amount_microdollars!);
        } else return Response.json({ error: "Not found", code: "not_found" }, { status: 404 });
        results.set(key, { ok: true });
        return Response.json({ ok: true });
      }
      if (request.headers.get("Authorization") !== `Service ${TEST_KEY}`) return Response.json({ error: "Invalid service key", code: "invalid_auth" }, { status: 401 });
      const viewed = /^\/v1\/service\/accounts\/([^/]+)$/.exec(path);
      if (request.method === "GET" && viewed) return Response.json(view(decodeURIComponent(viewed[1]!)));
      const body = (await request.json()) as Record<string, any>;
      if (path === "/v1/service/credits") {
        // tally's service_credit: from subetha's revenue to the user's balance, or with `into: "allowance"` their subetha allowance.
        const key = `credit:${request.headers.get("Idempotency-Key")}`;
        if (results.has(key)) return Response.json(results.get(key));
        if (body.spend_only && body.into !== "allowance") return Response.json({ error: "Spend-only credit goes into the allowance", code: "invalid_request" }, { status: 400 });
        if (tally.revenue < body.amount_microdollars) return Response.json({ error: "Revenue cannot go negative", code: "insufficient_revenue" }, { status: 409 });
        tally.revenue -= body.amount_microdollars;
        const to = body.into === "allowance" ? holds : users;
        to.set(body.account, (to.get(body.account) ?? 0) + body.amount_microdollars);
        tally.credits.push({ account: body.account, amount_microdollars: body.amount_microdollars, reason: body.reason, into: body.into, ...(body.spend_only ? { spend_only: true } : {}) });
        const result = { ok: true, account: body.account, credited_microdollars: body.amount_microdollars };
        results.set(key, result);
        return Response.json(result);
      }
      if (path === "/v1/service/leases") { grant(body.account, body.want_microdollars); return Response.json(view(body.account)); }
      if (path === "/v1/service/settlements") {
        return Response.json({ results: (body.items as any[]).map((item) => {
          if (results.has(item.settlement_id)) return results.get(item.settlement_id);
          const accepted = Math.min(item.amount_microdollars, lease(item.account).leased, holds.get(item.account) ?? 0);
          holds.set(item.account, (holds.get(item.account) ?? 0) - accepted);
          leases.set(item.account, { ...lease(item.account), leased: lease(item.account).leased - accepted });
          tally.revenue += accepted;
          grant(item.account, item.lease_want_microdollars ?? 0);
          const result = { status: 200, accepted_microdollars: accepted, rejected_microdollars: item.amount_microdollars - accepted, ...view(item.account) };
          results.set(item.settlement_id, result);
          return result;
        }) });
      }
      return Response.json({ error: "Not found", code: "not_found" }, { status: 404 });
    },
  };
  return tally;
}

export type FakeTally = ReturnType<typeof fakeTally>;

/** The tally every test talks to; test/setup.ts installs it. */
export const testTally = fakeTally();
