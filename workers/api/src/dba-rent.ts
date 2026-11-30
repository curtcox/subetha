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

const PRICES = prices as unknown as PriceTable;
type Device = { id: string; account_id: string; logical_id: string; dba_credential: string | null; dba_status_uri: string | null; dba_status_idx: number | null; dba_monthly_cap_micros: number | null; dba_expires_at: number | null; topups_12mo_micros: number; endpoints: number };
type Result = { failure?: Extract<ReserveResult, { ok: false }> };

/** Charge one logical device per day (an attached signing key is not another device). */
export async function meterDbaRent(env: Env, now: number): Promise<Map<string, Result>> {
  const { results } = await env.DB.prepare(`WITH candidates AS (
    SELECT d.*, COALESCE(d.dba_device, d.id) AS logical_id,
      ROW_NUMBER() OVER (PARTITION BY d.account_id, COALESCE(d.dba_device, d.id)
        ORDER BY d.dba_expires_at DESC, d.created_at DESC, d.id) AS rank
    FROM devices d WHERE d.revoked_at IS NULL AND (d.dba_device IS NOT NULL OR d.dba_credential IS NOT NULL)
  ) SELECT d.*, a.topups_12mo_micros,
    (SELECT COUNT(*) FROM endpoints e WHERE e.account_id = d.account_id AND e.owner_device = d.logical_id AND e.verified_at IS NOT NULL) AS endpoints
    FROM candidates d JOIN accounts a ON a.id = d.account_id WHERE d.rank = 1`).all<Device>();
  const out = new Map<string, Result>();
  const day = new Date(now).toISOString().slice(0, 10);
  for (const d of results) {
    let stopped = !d.dba_credential || !d.dba_expires_at || d.dba_expires_at <= now || !d.dba_status_uri || d.dba_status_idx === null;
    if (!stopped) {
      // Do not charge a revoked approval. Provider outages leave records for the next daily
      // attempt; they never authorize delivery or a new API operation here.
      try { stopped = await attachedCredentialRevoked(env, d.dba_status_uri!, d.dba_status_idx!); }
      catch { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
    }
    if (!stopped) {
      const tier = tierFor(PRICES, d.topups_12mo_micros ?? 0);
      const amount = Math.ceil((rentNanos(PRICES, "device_day", 1, tier) + rentNanos(PRICES, "endpoint_day", d.endpoints, tier)) / 1000);
      const r = await accountStub(env, d.account_id).charge(amount, `rent:${day}:dba:${d.logical_id}`, `dba:${d.dba_credential}:${day.slice(0, 7)}`, { tokenTotal: d.dba_monthly_cap_micros }, true, "sku=rent;authority=dba", true);
      if (r.ok) { out.set(d.account_id, out.get(d.account_id) ?? {}); continue; }
      if (r.code === "insufficient_balance") { out.set(d.account_id, { failure: r }); continue; }
      stopped = true;
    }
    if (stopped) {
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
