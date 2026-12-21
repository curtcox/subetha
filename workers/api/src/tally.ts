// Money lives in tally (the ledger shared with devicebasedauth.org, hashbin.org and cronly.org;
// ../tally, tally.devicebasedauth.org). An account's spending on subetha.us is metered in its
// AccountDO against a lease tally grants on the payer's subetha allowance (`hold:<acct>:subetha`)
// and settled in batches from the AccountDO alarm. tally's client is vendored unmodified in
// src/vendor/tally/.
//
// The payer is the devicebasedauth.org account linked to the subetha account (dba_links): paying
// needs a DBA identity (tally T10), and a Clerk organisation account is paid for by the DBA
// identity linked to it. In local mode every account pays from `local_<account id>` in the local
// tally, linked or not: a local issuer's DBA accounts have no money there.
import { dbaLinkQueries } from "./dba-links.ts";
import { createMeter, localMeter, type Meter, type MeterStorage, type Refusal } from "./vendor/tally/index.js";
import type { Env } from "./types.ts";

const SERVICE = "subetha";
const DEFAULT_ORIGIN = "https://tally.devicebasedauth.org";

type Send = (request: Request) => Promise<Response>;
let testTransport: Send | null = null;
/** Tests route tally calls to an in-memory tally (test/fake-tally.ts). */
export function setTallyTransportForTests(send: Send | null) { testTransport = send; }

/** Where a user adds money or allowance: tally's page for subetha. */
export function topupUrl(env: Env): string {
  try {
    const url = new URL(env.TALLY_ORIGIN || DEFAULT_ORIGIN);
    if (url.username || url.password) return `${DEFAULT_ORIGIN}/?service=${SERVICE}`;
    return new URL(`/?service=${SERVICE}`, url).href;
  } catch { return `${DEFAULT_ORIGIN}/?service=${SERVICE}`; }
}

const origin = (env: Env) => env.TALLY_ORIGIN || DEFAULT_ORIGIN;

/**
 * How subetha reaches tally: the TALLY service binding when there is one, else HTTPS to an
 * explicitly configured TALLY_ORIGIN (http to localhost only in local mode). Null when neither.
 */
export function tallyFetch(env: Env): Send | null {
  if (testTransport) return testTransport;
  if (env.TALLY?.fetch) return (request) => env.TALLY!.fetch(request);
  if (!env.TALLY_ORIGIN) return null;
  try {
    const url = new URL(env.TALLY_ORIGIN);
    const local = env.ENVIRONMENT === "local" && url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.username || url.password || (url.protocol !== "https:" && !local)) return null;
  } catch { return null; }
  return (request) => fetch(request);
}

export type TallyMeter = Pick<Meter, "authorize" | "refund" | "ensure" | "refresh" | "flush" | "state" | "nextFlushAt"> & { configured: boolean };

/**
 * The meter for an AccountDO's storage. Without a way to reach tally and a key (a deployment
 * before TALLY_KEY is set) every renewal is refused as unavailable: paid work fails closed.
 */
export function tallyMeter(env: Env, storage: MeterStorage): TallyMeter {
  const send = tallyFetch(env);
  const key = testTransport ? "tly_subetha_test" : env.TALLY_KEY;
  if (!send || !key) {
    const local = localMeter({ storage });
    const unavailable = async (_acct: string, amount = 0): Promise<Refusal> => ({ ok: false, code: "ledger_unavailable", required_microdollars: amount });
    return {
      configured: false,
      authorize: async (acct, price) => { const r = await local.authorize(acct, price); return r.ok ? r : unavailable(acct, price); },
      refund: (acct, amount) => local.refund(acct, amount),
      ensure: unavailable, refresh: unavailable, state: (acct) => local.state(acct),
      flush: async () => ({ sent: 0, failed: 0, next_at: null }), nextFlushAt: async () => null,
    };
  }
  return Object.assign(createMeter({ service: SERVICE, storage, ledger: { fetch: send, key, origin: origin(env) } }), { configured: true });
}

/** The tally account that pays for subetha account `accountId`, or null (no DBA link). */
export async function payerOf(env: Pick<Env, "DB" | "ENVIRONMENT">, accountId: string): Promise<string | null> {
  if (env.ENVIRONMENT === "local") return `local_${accountId}`;
  const row = await dbaLinkQueries.dbaAccountByAccountId(env.DB).bind(accountId).first<{ dba_account: string }>();
  return row?.dba_account ?? null;
}

/**
 * tally's service credit into the allowance: subetha's revenue to `account`'s subetha allowance
 * (money subetha already settled and gives back, or a funded invite's credit), spendable here at
 * once. Keyed by `key`, so a retry with the same key credits once. "unknown" means tally may have
 * posted it: retry with the same key, never a new one. `spendOnly` credit can be spent here but
 * never withdrawn, moved or refunded (tally T30).
 */
export async function serviceCredit(env: Env, account: string, amount: number, key: string, reason: string, spendOnly = false): Promise<"ok" | "refused" | "unknown"> {
  const send = tallyFetch(env);
  const secret = testTransport ? "tly_subetha_test" : env.TALLY_KEY;
  if (!send || !secret) return "refused";
  try {
    const r = await send(new Request(`${origin(env)}/v1/service/credits`, {
      method: "POST",
      headers: { Authorization: `Service ${secret}`, "Content-Type": "application/json", "Idempotency-Key": key.slice(0, 200) },
      body: JSON.stringify({ account, amount_microdollars: amount, reason: reason.slice(0, 200), into: "allowance", ...(spendOnly ? { spend_only: true } : {}) }),
    }));
    // A 4xx is tally's answer: nothing was posted. A 5xx or no answer may have been posted.
    return r.ok ? "ok" : r.status < 500 ? "refused" : "unknown";
  } catch { return "unknown"; }
}

/** tally's view of `account` for subetha, including `topups_12mo_microdollars` (volume tiers, T13). */
export async function accountView(env: Env, account: string): Promise<{ held_microdollars: number; topups_12mo_microdollars?: number } | null> {
  const send = tallyFetch(env);
  const secret = testTransport ? "tly_subetha_test" : env.TALLY_KEY;
  if (!send || !secret) return null;
  try {
    const r = await send(new Request(`${origin(env)}/v1/service/accounts/${encodeURIComponent(account)}`, { headers: { Authorization: `Service ${secret}` } }));
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/**
 * Local development only: adds `amount` µ$ to `account`'s money in a local tally and moves it into
 * the subetha allowance, as a top-up would. tally refuses these routes outside local mode.
 */
export async function devFund(env: Env, account: string, amount: number, key: string): Promise<boolean> {
  const send = tallyFetch(env);
  if (!send || env.ENVIRONMENT !== "local") return false;
  for (const [path, body, suffix] of [["/v1/dev/topups", { credit_microdollars: amount }, "topup"], [`/v1/allowances/${SERVICE}`, { amount_microdollars: amount }, "allowance"]] as const) {
    const r = await send(new Request(`${origin(env)}${path}`, { method: "POST", headers: { Authorization: `LocalDev ${account}`, "Content-Type": "application/json", "Idempotency-Key": `subetha-dev-${suffix}-${key}` }, body: JSON.stringify(body) }));
    if (!r.ok) return false;
  }
  return true;
}
