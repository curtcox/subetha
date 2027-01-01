import { actionPriceMicros } from "@subetha/pricing";
import { ulid } from "@subetha/sdk/protocol";
import { accountQueries, accountTier, audit, invalidateAccount, MAX_OTHER_HANDLES, validateHandle } from "./accounts.ts";
import { actorOf, callerOf, requireAccount, requireAdmin } from "./auth.ts";
import { relayProfiles } from "./profiles.ts";
import { DBA_NAMESPACE } from "./dba.ts";
import { dbaDevicePrincipal, type DbaDevicePrincipal } from "./notify.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import { principal, type App } from "./http.ts";
import { meterApiRequest } from "./keys.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { NAME_HELD_ELSEWHERE, nameHeldElsewhere } from "./names.ts";
import { PRICES } from "./price-table.ts";
import { RESERVED_NAMES } from "./reserved-names.ts";
import type { Env, Principal } from "./types.ts";

const STALE_MS = 2 * 60_000;

interface Claim {
  handle: string;
  account_id: string;
  actor: string;
  ref: string;
  price_micros: number;
  started_at: number;
}

const held = (env: Env, handle: string) => accountQueries.idByHandle(env.DB).bind(handle).first<{ id: string }>();
const pending = (env: Env, handle: string) => env.DB.prepare("SELECT * FROM handle_claims WHERE handle = ?").bind(handle).first<Claim>();
const discard = (env: Env, ref: string) => env.DB.prepare("DELETE FROM handle_claims WHERE ref = ?").bind(ref).run();

// Bind ?1 to the requested handle and ?2 to the account, at reservation and at settlement.
const otherHandles = `SELECT COUNT(*) FROM handles AS h WHERE h.account_id = ?2
  AND h.handle IS NOT (SELECT handle FROM accounts WHERE id = ?2)`;

export function additionalHandle(value: unknown): string {
  const handle = validateHandle(typeof value === "string" ? value.replace(/^@/, "") : value);
  if (RESERVED_NAMES.has(handle)) throw new ApiError("conflict", "handle is reserved");
  return handle;
}

async function refund(env: Env, row: Claim) {
  await accountStub(env, row.account_id).adjust(row.price_micros, `refund:${row.ref}`, `refund: handle @${row.handle} was not delivered`);
}

async function settle(env: Env, row: Claim): Promise<boolean> {
  const { account_id: id, ref, handle, started_at: started } = row;
  if (!(await accountStub(env, id).hasCharge(ref))) {
    await discard(env, ref);
    return false;
  }
  const wrote = await env.DB.prepare(`INSERT OR IGNORE INTO handles (handle, account_id, added_at)
    SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM handle_claims WHERE ref = ?4)
      AND EXISTS (SELECT 1 FROM accounts WHERE id = ?2 AND merged_into IS NULL)
      AND (${otherHandles}) < ?5 AND NOT EXISTS (${NAME_HELD_ELSEWHERE})`)
    .bind(handle, id, started, ref, MAX_OTHER_HANDLES).run();
  const got = wrote.meta.changes > 0 || (await held(env, handle))?.id === id;
  if (got) {
    await invalidateAccount(env, id);
    if (wrote.meta.changes) await audit(env, id, row.actor, "account.handle.claim", { handle, price_usd_micros: row.price_micros });
  } else await refund(env, row);
  await discard(env, ref);
  return got;
}

export async function settleHandleClaims(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM handle_claims WHERE started_at < ? LIMIT 100").bind(now - STALE_MS).all<Claim>();
  for (const row of results) await settle(env, row).catch((e) => console.error("settle handle claim", row.handle, e));
}

export async function quoteHandle(env: Env, id: string, handle: string) {
  const [owner, lock, other, name, tier] = await Promise.all([
    held(env, handle), pending(env, handle),
    env.DB.prepare(`SELECT (${otherHandles}) + (SELECT COUNT(*) FROM handle_claims WHERE account_id = ?2 AND handle <> ?1) AS total`)
      .bind(handle, id).first<number>("total"),
    nameHeldElsewhere(env.DB).bind(handle, id).first(), accountTier(env, id),
  ]);
  const owned = owner?.id === id;
  const available = !owner && !name && (!lock || lock.account_id === id) && Number(other) < MAX_OTHER_HANDLES;
  const price = lock?.account_id === id ? lock.price_micros : actionPriceMicros(PRICES, "record_change", tier);
  return { handle, owned, available, price_usd_micros: owned ? 0 : price };
}

/** An interrupted charge can be retried with the same ref. Another account or an unrelated claim cannot consume it. */
export async function claimHandle(env: Env, p: Principal, id: string, handle: string) {
  const existing = await pending(env, handle);
  if (existing && existing.started_at < Date.now() - STALE_MS) await settle(env, existing);
  const offer = await quoteHandle(env, id, handle);
  if (offer.owned) return { handle, charged_usd_micros: 0 };
  if (!offer.available) throw new ApiError("conflict", "handle is unavailable or the account's additional-handle limit is reached");
  await env.DB.prepare(`INSERT OR IGNORE INTO handle_claims (handle, account_id, actor, ref, price_micros, started_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE NOT EXISTS (SELECT 1 FROM handles WHERE handle = ?1)
      AND NOT EXISTS (${NAME_HELD_ELSEWHERE}) AND (${otherHandles})
        + (SELECT COUNT(*) FROM handle_claims WHERE account_id = ?2) < ?7`)
    .bind(handle, id, actorOf(p), ledgerRef("handle_claim", handle, ulid()), offer.price_usd_micros, Date.now(), MAX_OTHER_HANDLES).run();
  const row = await pending(env, handle);
  if (!row && (await held(env, handle))?.id === id) return { handle, charged_usd_micros: 0 };
  if (!row || row.account_id !== id) throw new ApiError("conflict", "handle availability changed: check again");
  const caller = callerOf(p), acct = accountStub(env, id);
  const charge = await acct.charge(row.price_micros, row.ref, caller.tokenId, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total }, true, "sku=record_change");
  if (!charge.ok) {
    await settle(env, row);
    if (charge.code === "insufficient_balance") throw new ApiError("insufficient_balance", "balance too low to claim this handle", { required_microdollars: row.price_micros, shortfall_usd_micros: charge.shortfall });
    if (charge.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
    throw new ApiError("spend_cap_exceeded", `spend cap reached: ${charge.cap}`);
  }
  if (!(await settle(env, row))) throw new ApiError("conflict", "handle availability changed and the charge was refunded: check again");
  return { handle, charged_usd_micros: row.price_micros };
}

/** A device asks about a handle only where its credential lets it set something up there. */
function requireHandleGrant(device: DbaDevicePrincipal, handle: string): void {
  const grants = relayProfiles().flatMap((p) => p.handleGrant ?? []);
  if (grants.some((g) => device.dba.canRequestOnline(g, `@${handle}`))) return;
  const scopes = grants.map((g) => `${DBA_NAMESPACE}:${g}`);
  throw new ApiError("forbidden", `this credential has no grant for ${scopes.join(" or ") || "handles"} on @${handle}`, scopes[0] ? { required_scope: scopes[0] } : undefined);
}

export function registerHandleClaimRoutes(app: App) {
  app.get("/v1/account/handles/:handle", async (c) => {
    const p = await principal(c), device = dbaDevicePrincipal(p);
    const id = device ? requireAccount(p) : requireAdmin(p);
    const handle = additionalHandle(c.req.param("handle"));
    if (device) requireHandleGrant(device, handle);
    await meterApiRequest(c.env, id, p, "api");
    return c.json(await quoteHandle(c.env, id, handle));
  });
  app.put("/v1/account/handles/:handle", async (c) => {
    const p = await principal(c);
    return c.json(await claimHandle(c.env, p, requireAdmin(p), additionalHandle(c.req.param("handle"))));
  });
}
