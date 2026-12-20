// Delegated devices and their push endpoints keep their approving credential's allowance.
// Account-owned resources retain the ordinary rent/freeze policy in cron.ts.
import { rentNanos, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { audit } from "./accounts.ts";
import { attachedCredentialRevoked } from "./dba.ts";
import { closeDeviceStreams } from "./devices.ts";
import { accountStub } from "./durable/account.ts";
import type { ReserveResult } from "./ledger.ts";
import { deleteDeviceEndpoints } from "./notify.ts";
import type { Env } from "./types.ts";
import { billedThrough, daysDue, DAY_MS, effectiveRentPeriodDays, rentMinBillMicros, rentPeriodDays, unitDaysSql } from "./rent-period.ts";
import { ledgerRef } from "./ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
type Device = { id: string; account_id: string; logical_id: string; created_at: number; rent_billed_through: number | null; dba_credential: string | null; dba_status_uri: string | null; dba_status_idx: number | null; dba_monthly_cap_micros: number | null; dba_expires_at: number | null; topups_12mo_micros: number; endpoints: number };
type Result = { failure?: Extract<ReserveResult, { ok: false }> };

/**
 * Reserves each logical delegated device's rent in advance per period (PRINCIPLES.md §4.1.3) and
 * settles at period end for the exact days it and its owned endpoints existed (rent-period.ts).
 */
export async function meterDbaRent(env: Env, now: number): Promise<Map<string, Result>> {
  const period = rentPeriodDays(env);
  const minBill = rentMinBillMicros(env);
  const { results } = await env.DB.prepare(`WITH candidates AS (
    SELECT d.*, COALESCE(d.dba_device, d.id) AS logical_id,
      ROW_NUMBER() OVER (PARTITION BY d.account_id, COALESCE(d.dba_device, d.id)
        ORDER BY d.dba_expires_at DESC, d.created_at DESC, d.id) AS rank
    FROM devices d WHERE d.revoked_at IS NULL AND (d.dba_device IS NOT NULL OR d.dba_credential IS NOT NULL)
  ) SELECT d.*, a.topups_12mo_micros,
    0 AS endpoints
    FROM candidates d JOIN accounts a ON a.id = d.account_id WHERE d.rank = 1`).all<Device>();
  const out = new Map<string, Result>();
  const day = new Date(now).toISOString().slice(0, 10);
  for (const d of results) {
    const holdRef = ledgerRef("rent_hold", "dba", d.logical_id);
    let stopped = !d.dba_credential || !d.dba_expires_at || d.dba_expires_at <= now || !d.dba_status_uri || d.dba_status_idx === null;
    const since = billedThrough(d.rent_billed_through, now);
    if (d.rent_billed_through === null) await env.DB.prepare("UPDATE devices SET rent_billed_through = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND rent_billed_through IS NULL").bind(since, d.account_id, d.logical_id).run();
    const due = daysDue(since, now);
    if (!stopped && period === 1 && minBill === 0 && due < 1) { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
    if (!stopped) {
      // Do not charge or reserve on a revoked approval. Provider outages leave records for the next
      // daily attempt; they never authorize delivery or a new API operation here.
      try { stopped = await attachedCredentialRevoked(env, d.dba_status_uri!, d.dba_status_idx!); }
      catch { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
    }
    if (!stopped) {
      const tier = tierFor(PRICES, d.topups_12mo_micros ?? 0);
      const tokenId = `dba:${d.dba_credential}:${day.slice(0, 7)}`;
      const caps = { tokenTotal: d.dba_monthly_cap_micros };
      const meta = "authority=dba";
      const epUnits = await env.DB.prepare(
        `SELECT COALESCE(SUM(${unitDaysSql("e.verified_at")}), 0) AS accrued, COUNT(*) AS active
         FROM endpoints e WHERE e.account_id = ?4 AND e.owner_device = ?5 AND e.verified_at IS NOT NULL`,
      ).bind(Math.max(1, due), now, since, d.account_id, d.logical_id).first<{ accrued: number; active: number }>();
      const epAccrued = epUnits?.accrued ?? 0;
      const epActive = epUnits?.active ?? 0;
      const dailyNanos = rentNanos(PRICES, "device_day", 1, tier) + rentNanos(PRICES, "endpoint_day", epActive, tier);
      const effPeriod = effectiveRentPeriodDays(period, dailyNanos, minBill);

      if (due < effPeriod) {
        const remaining = effPeriod - due;
        const devAccrued = due > 0 ? Math.min(due, Math.max(1, Math.ceil((now - Math.max(d.created_at, since)) / DAY_MS))) : 0;
        const holdAmount = Math.ceil((rentNanos(PRICES, "device_day", devAccrued + remaining, tier) + rentNanos(PRICES, "endpoint_day", (due > 0 ? epAccrued : 0) + epActive * remaining, tier)) / 1000);
        const r = await accountStub(env, d.account_id).ensureRentHold(holdAmount, holdRef, tokenId, caps, meta);
        if (r.ok) { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
        if (r.code === "insufficient_balance") { out.set(d.account_id, { failure: r }); continue; }
        stopped = true;
      } else {
        const deviceDays = Math.min(due, Math.max(1, Math.ceil((now - Math.max(d.created_at, since)) / DAY_MS)));
        const amount = Math.ceil((rentNanos(PRICES, "device_day", deviceDays, tier) + rentNanos(PRICES, "endpoint_day", epAccrued, tier)) / 1000);
        const r = await accountStub(env, d.account_id).settleRentHold(holdRef, amount, ledgerRef("rent", day, "dba", d.logical_id), tokenId, caps, meta);
        if (r.ok) {
          await env.DB.prepare("UPDATE devices SET rent_billed_through = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ?").bind(now, d.account_id, d.logical_id).run();
          if (effPeriod > 1) {
            const nextHold = Math.ceil((rentNanos(PRICES, "device_day", effPeriod, tier) + rentNanos(PRICES, "endpoint_day", epActive * effPeriod, tier)) / 1000);
            const next = await accountStub(env, d.account_id).ensureRentHold(nextHold, holdRef, tokenId, caps, meta);
            if (!next.ok) {
              if (next.code === "insufficient_balance") { out.set(d.account_id, { failure: next }); continue; }
              stopped = true;
            }
          }
          if (!stopped) { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
        } else if (r.code === "insufficient_balance") {
          out.set(d.account_id, { failure: r }); continue;
        } else {
          stopped = true;
        }
      }
    }
    if (stopped) {
      await accountStub(env, d.account_id).releaseRentHold(holdRef);
      // A grant's exhausted cap must not freeze unrelated owner resources. Revoking these local
      // rows stops their storage rent and requires a newly issued approval before they return.
      const keys = await env.DB.prepare("SELECT id FROM devices WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND revoked_at IS NULL").bind(d.account_id, d.logical_id).all<{ id: string }>();
      for (const key of keys.results) await closeDeviceStreams(env, d.account_id, key.id, "creating credential expired, revoked or exhausted");
      await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND COALESCE(dba_device, id) = ? AND revoked_at IS NULL").bind(now, d.account_id, d.logical_id).run();
      await deleteDeviceEndpoints(env, d.account_id, d.logical_id, "creating credential expired, revoked or exhausted");
      await audit(env, d.account_id, "cron", "device.delegated_rent_stopped", { id: d.logical_id, credential: d.dba_credential });
    }
  }
  return out;
}
