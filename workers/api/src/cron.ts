import { settleNames } from "./names.ts";
import { meterDbaRent } from "./dba-rent.ts";
// Scheduled jobs (PLAN §7, §8, §14): rent metering, freeze/cleanup, reconciliation, Twilio
// repricing, and the nightly D1 backup.
import { livePriceMicros, rentNanos, tierFor, type PriceTable, type SkuPrice } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { audit, invalidateAccount, recomputeAccountTopups12mo } from "./accounts.ts";
import { deleteAccountAttachments } from "./attachments.ts";
import { backupDatabase } from "./backup.ts";
import { syncAccountEndpoints } from "./control.ts";
import { sweepDeviceEndpoints } from "./notify.ts";
import { sweepMcpSubscriptions } from "./mcp-events.ts";
import { accountStub } from "./durable/account.ts";
import { sendAccountNotice, WARNING_DAYS_BEFORE } from "./notices.ts";
import { DEST_PRICES_KEY, INTL_COUNTRIES, type DestinationPrices } from "./delivery/destinations.ts";
import { emitMetric } from "./telemetry.ts";
import { stageSiteEvent } from "./site-event-producer.ts";
import { billedThrough, daysDue, effectiveRentPeriodDays, rentMinBillMicros, rentPeriodDays, unitDaysSql } from "./rent-period.ts";
import type { Env } from "./types.ts";
import { IDEMPOTENCY_TTL_MS } from "./idempotency.ts";
import { renewTransforms } from "./transforms.ts";
import { dropAccountCredentials, renewEndpointCredentials } from "./as-me.ts";
import { dropAccountVoiceCredentials, renewVoiceCredentials } from "./guarded-voice-creds.ts";
import { sweepExpiredVoiceSessions } from "./guarded-voice.ts";
import { deleteR2Files } from "./chat/media.ts";
import { ledgerRef } from "./ledger-refs.ts";

const PRICES = prices as unknown as PriceTable;
const GRACE_DAYS = 30;
export const CIRCUIT_KEY = "circuit:telephony";
export const RELAY_CIRCUIT_KEY = "circuit:relay";
/** Minimum daily Twilio spend (µ$) before the divergence breaker evaluates margin (avoids noise on tiny test traffic). */
export const DIVERGENCE_NOISE_MICROS = 250_000; // $0.25

export const accountCircuitKey = (accountId: string) => `circuit:telephony:acct:${accountId}`;

/** Returns the active telephony circuit-breaker reason (global or per-account), or null if open for business. */
export async function checkTelephonyCircuit(env: Env, accountId: string): Promise<string | null> {
  const [global, acct] = await Promise.all([env.CACHE.get(CIRCUIT_KEY), env.CACHE.get(accountCircuitKey(accountId))]);
  return global ?? acct;
}

/** Returns the active relay-wide (non-telephony + telephony) circuit-breaker reason, or null if open for business. */
export async function checkRelayCircuit(env: Env): Promise<string | null> {
  return env.CACHE.get(RELAY_CIRCUIT_KEY);
}

/** Trips the relay-wide circuit breaker (PRINCIPLES.md §4.3.1), halting publishes and deliveries until cleared or expired. */
export async function tripRelayCircuit(env: Env, reason: string, ttlS = 2 * 86_400): Promise<void> {
  const value = `open: ${reason}`;
  await env.CACHE.put(RELAY_CIRCUIT_KEY, value, { expirationTtl: ttlS });
  emitMetric(env, { accountId: "system", event: "circuit", transport: "relay", outcome: "tripped", detail: reason });
}

/** Clears the relay-wide circuit breaker. */
export async function clearRelayCircuit(env: Env): Promise<void> {
  await env.CACHE.delete(RELAY_CIRCUIT_KEY);
}

/** Trips a per-account telephony circuit breaker (PLAN §8). */
export async function tripAccountTelephonyCircuit(env: Env, accountId: string, reason: string, ttlS = 30 * 86_400): Promise<void> {
  const value = `open: ${reason}`;
  await env.CACHE.put(accountCircuitKey(accountId), value, { expirationTtl: ttlS });
  await audit(env, accountId, "system", "circuit.telephony_tripped", { reason });
  emitMetric(env, { accountId, event: "circuit", transport: "sms", outcome: "tripped", detail: reason });
}

/**
 * Compares prior-UTC-day total net metered spend across all SKUs against optional
 * `RELAY_DAILY_COST_CAP_MICROS` (PRINCIPLES.md §4.3.1). Trips `circuit:relay` when exceeded.
 */
export async function checkRelayDailyCap(env: Env, now: number): Promise<{ tripped: boolean; spendMicros: number; capMicros: number } | null> {
  const capMicros = Number(env.RELAY_DAILY_COST_CAP_MICROS ?? 0);
  if (!Number.isFinite(capMicros) || capMicros <= 0) return null;
  const todayStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const yestStart = todayStart - 86_400_000;
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(-amount), 0) AS net
       FROM ledger_journal
      WHERE time >= ? AND time < ? AND kind IN ('charge', 'reserve', 'settle', 'release', 'lease', 'lease_return')`,
  ).bind(yestStart, todayStart).first<{ net: number }>();
  const spendMicros = Math.max(0, Number(row?.net ?? 0));
  if (spendMicros > capMicros) {
    const reason = `daily relay spend cap exceeded ($${(spendMicros / 1e6).toFixed(2)} > cap $${(capMicros / 1e6).toFixed(2)})`;
    await tripRelayCircuit(env, reason);
    return { tripped: true, spendMicros, capMicros };
  }
  return { tripped: false, spendMicros, capMicros };
}

export async function runCron(cron: string, env: Env, now: number) {
  if (cron === "17 3 * * *") {
    await refreshVolumeTiers(env, now);
    await meterRent(env, now);
    await checkTwilioPrices(env);
    await checkProviderDivergence(env, now);
    await checkRelayDailyCap(env, now);
    await repriceDestinations(env, now);
    await deleteExpiredFiles(env, now);
    // Push endpoints of devicebasedauth.org devices whose credential was revoked (subetha:notify).
    await sweepDeviceEndpoints(env).catch((e) => console.error("sweepDeviceEndpoints", e));
    // MCP event subscriptions that ended or whose connector was revoked.
    await sweepMcpSubscriptions(env, now).catch((e) => console.error("sweepMcpSubscriptions", e));
    // Topic transforms' devicebasedauth.org credentials, renewed a week before they end.
    await renewTransforms(env, now).catch((e) => console.error("renewTransforms", e));
    // Purchases of global topic names that were interrupted half way.
    await settleNames(env).catch((e) => console.error("settleNames", e));
    await renewEndpointCredentials(env, now).catch((e) => console.error("renewEndpointCredentials", e));
    await renewVoiceCredentials(env, now).catch((e) => console.error("renewVoiceCredentials", e));
    await sweepExpiredVoiceSessions(env, now).catch((e) => console.error("sweepExpiredVoiceSessions", e));
    // Device codes live 10 minutes; approved ones are kept a day for the device's last poll.
    await env.DB.prepare("DELETE FROM device_codes WHERE expires_at < ?").bind(now - 86_400_000).run();
    await env.DB.prepare("DELETE FROM verify_sends WHERE sent_at < ?").bind(now - 86_400_000).run();
    await env.DB.prepare("DELETE FROM idempotency_keys WHERE created_at < ?").bind(now - IDEMPOTENCY_TTL_MS).run();
    await backupDatabase(env, now);
  }
}

/** Refreshes rolling 12-month top-ups from tally so expired top-ups drop off volume tiers. */
export async function refreshVolumeTiers(env: Env, now: number) {
  const { results } = await env.DB.prepare("SELECT account_id FROM dba_links UNION SELECT id FROM accounts WHERE topups_12mo_micros > 0").all<{ account_id: string }>();
  for (const r of results) await recomputeAccountTopups12mo(env, r.account_id, now);
}

/**
 * Rent for enrolled devices and verified endpoints, reserved in advance for each rent period
 * (weekly by default, rent-period.ts; PRINCIPLES.md §4.1.3) and settled at period end for the
 * exact days each existed, releasing unused holds back to available. A devicebasedauth.org device
 * and the signing key it attached are one device. Freeze grace checks still run daily.
 */
export async function meterRent(env: Env, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  const period = rentPeriodDays(env);
  const minBill = rentMinBillMicros(env);
  const delegated = await meterDbaRent(env, now);
  const HOLD_REF = ledgerRef("rent_hold", "acct");
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.email, a.frozen_since, a.topups_12mo_micros, a.rent_billed_through,
      EXISTS (SELECT 1 FROM devices d WHERE d.account_id = a.id AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS devices,
      EXISTS (SELECT 1 FROM endpoints e WHERE e.account_id = a.id AND e.verified_at IS NOT NULL AND e.owner_device IS NULL) AS endpoints
     FROM accounts a`).all<{ id: string; email: string | null; frozen_since: number | null; topups_12mo_micros: number; rent_billed_through: number | null; devices: number; endpoints: number }>();
  for (const a of results) {
    const hasOwn = !!(a.devices || a.endpoints);
    if (!hasOwn && !delegated.has(a.id)) {
      await accountStub(env, a.id).releaseRentHold(HOLD_REF);
      if (a.frozen_since) {
        await env.DB.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ?").bind(a.id).run();
        await invalidateAccount(env, a.id);
      }
      continue;
    }
    const tier = tierFor(PRICES, a.topups_12mo_micros ?? 0);
    const since = billedThrough(a.rent_billed_through, now);
    if (a.rent_billed_through === null) await env.DB.prepare("UPDATE accounts SET rent_billed_through = ? WHERE id = ? AND rent_billed_through IS NULL").bind(since, a.id).run();
    const due = daysDue(since, now);
    const failure = delegated.get(a.id)?.failure;
    let r: { ok: boolean } | NonNullable<typeof failure> = failure ?? { ok: true };
    let devices = 0, endpoints = 0, devNanos = 0, epNanos = 0, micros = 0;
    if (!failure && hasOwn) {
      if (period === 1 && minBill === 0 && due < 1) {
        if (!a.frozen_since) continue;
        r = { ok: false };
      } else {
        const units = await env.DB.prepare(`SELECT
          (SELECT COALESCE(SUM(${unitDaysSql("d.created_at")}), 0) FROM devices d WHERE d.account_id = ?4 AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS devices,
          (SELECT COUNT(*) FROM devices d WHERE d.account_id = ?4 AND d.revoked_at IS NULL AND d.dba_device IS NULL AND d.dba_credential IS NULL) AS active_devices,
          (SELECT COALESCE(SUM(${unitDaysSql("e.verified_at")}), 0) FROM endpoints e WHERE e.account_id = ?4 AND e.verified_at IS NOT NULL AND e.owner_device IS NULL) AS endpoints,
          (SELECT COUNT(*) FROM endpoints e WHERE e.account_id = ?4 AND e.verified_at IS NOT NULL AND e.owner_device IS NULL) AS active_endpoints`).bind(Math.max(1, due), now, since, a.id).first<{ devices: number; active_devices: number; endpoints: number; active_endpoints: number }>();
        const activeDevs = units?.active_devices ?? 0;
        const activeEps = units?.active_endpoints ?? 0;
        const dailyNanos = rentNanos(PRICES, "device_day", activeDevs, tier) + rentNanos(PRICES, "endpoint_day", activeEps, tier);
        const effPeriod = effectiveRentPeriodDays(period, dailyNanos, minBill);
        if (due < effPeriod) {
          const remaining = effPeriod - due;
          const holdDevDays = (due > 0 ? (units?.devices ?? 0) : 0) + activeDevs * remaining;
          const holdEpDays = (due > 0 ? (units?.endpoints ?? 0) : 0) + activeEps * remaining;
          micros = Math.ceil((rentNanos(PRICES, "device_day", holdDevDays, tier) + rentNanos(PRICES, "endpoint_day", holdEpDays, tier)) / 1000);
          r = micros ? await accountStub(env, a.id).ensureRentHold(micros, HOLD_REF, null, {}) : { ok: true };
        } else {
          devices = units?.devices ?? 0; endpoints = units?.endpoints ?? 0;
          devNanos = rentNanos(PRICES, "device_day", devices, tier);
          epNanos = rentNanos(PRICES, "endpoint_day", endpoints, tier);
          micros = Math.ceil((devNanos + epNanos) / 1000);
          // Rent bypasses user pause and spend caps (checking balance only) so funded paused accounts aren't frozen/deleted.
          r = micros ? await accountStub(env, a.id).settleRentHold(HOLD_REF, micros, ledgerRef("rent", day), null, {}) : { ok: true };
          if (r.ok) {
            await env.DB.prepare("UPDATE accounts SET rent_billed_through = ? WHERE id = ?").bind(now, a.id).run();
            if (effPeriod > 1) {
              const nextMicros = Math.ceil((rentNanos(PRICES, "device_day", activeDevs * effPeriod, tier) + rentNanos(PRICES, "endpoint_day", activeEps * effPeriod, tier)) / 1000);
              if (nextMicros) r = await accountStub(env, a.id).ensureRentHold(nextMicros, HOLD_REF, null, {});
            }
          }
        }
      }
    } else if (!failure && !hasOwn) {
      await accountStub(env, a.id).releaseRentHold(HOLD_REF);
    }
    if (r.ok) {
      if (devices) emitMetric(env, { accountId: a.id, event: "rent", sku: "device_day", revenueMicros: Math.ceil(devNanos / 1000), units: devices });
      if (endpoints) emitMetric(env, { accountId: a.id, event: "rent", sku: "endpoint_day", revenueMicros: Math.ceil(epNanos / 1000), units: endpoints });
      if (a.frozen_since) {
        await env.DB.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ?").bind(a.id).run();
        await invalidateAccount(env, a.id);
        await syncAccountEndpoints(env, a.id); // endpoints deliver again
      }
      continue;
    }
    if (!a.frozen_since) {
      // Freeze: the account's endpoints drop out of every topic's delivery plan until it pays
      // again (records are kept for the grace period).
      await env.DB.prepare("UPDATE accounts SET frozen_since = ? WHERE id = ?").bind(now, a.id).run();
      await audit(env, a.id, "cron", "account.frozen", { micros });
      await invalidateAccount(env, a.id);
      await syncAccountEndpoints(env, a.id);
      await sendAccountNotice(env, a, "frozen", now, GRACE_DAYS);
      await stageSiteEvent(env, a.id, { type: "account.frozen", id: String(now), data: { reason: "rent_unpaid", grace_days: GRACE_DAYS } });
    } else if (now - a.frozen_since > GRACE_DAYS * 86_400_000) {
      await accountStub(env, a.id).releaseRentHold(HOLD_REF);
      await deleteAccountAttachments(env, a.id);
      await dropAccountCredentials(env, a.id);
      await dropAccountVoiceCredentials(env, a.id, "cancelled");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM subscriptions WHERE endpoint_id IN (SELECT id FROM endpoints WHERE account_id = ?)").bind(a.id),
        env.DB.prepare("DELETE FROM slack_bindings WHERE account_id = ?").bind(a.id),
        env.DB.prepare("DELETE FROM ingest_sources WHERE account_id = ?").bind(a.id),
        env.DB.prepare("DELETE FROM endpoints WHERE account_id = ?").bind(a.id),
        env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, a.id),
        env.DB.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ?").bind(a.id),
      ]);
      await invalidateAccount(env, a.id);
      await audit(env, a.id, "cron", "account.resources_deleted", { after_days: GRACE_DAYS });
      await sendAccountNotice(env, a, "deleted", a.frozen_since, GRACE_DAYS);
    } else {
      // Still in the grace period: retry a freeze notice that failed, then warn a week ahead.
      await sendAccountNotice(env, a, "frozen", a.frozen_since, GRACE_DAYS);
      if (now - a.frozen_since >= (GRACE_DAYS - WARNING_DAYS_BEFORE) * 86_400_000) {
        await sendAccountNotice(env, a, "deletion_warning", a.frozen_since, GRACE_DAYS);
      }
    }
  }
}

/**
 * The most one provider unit (`component` of `sku`, e.g. Twilio's share of an SMS segment) may
 * cost before the SKU's cheapest tier falls below the minimum margin (PLAN §8, rules 2 and 5).
 */
export function providerCeilingUsd(sku: SkuPrice, component: string, minMargin = PRICES.min_margin): number {
  const cheapest = Math.min(...Object.values(sku.price_nanos));
  const others = sku.cost_nanos - (sku.components_nanos[component] ?? 0);
  return (cheapest * (1 - minMargin) - others) / 1e9;
}

/**
 * Pulls Twilio's live US prices for outbound SMS and voice and trips the telephony circuit (which
 * pauses SMS and voice deliveries) if either is unknown or above what our prices can absorb
 * without breaking the margin floor. Closes it again once both are back under.
 */
export async function checkTwilioPrices(env: Env) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return;
  const headers = { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` };
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(`https://pricing.twilio.com/v2/${path}`, { headers });
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
    return (await r.json()) as T;
  };
  const prices = (xs: { current_price?: string }[] | undefined) => (xs ?? []).map((p) => Number(p.current_price ?? 0)).filter((n) => Number.isFinite(n));
  try {
    const sms = await get<{ outbound_sms_prices?: { prices?: { current_price?: string }[] }[] }>("Messaging/Countries/US");
    const voice = await get<{ outbound_prefix_prices?: { current_price?: string }[] }>("Voice/Countries/US");
    const checks = [
      { name: "SMS", max: Math.max(0, ...(sms.outbound_sms_prices ?? []).flatMap((c) => prices(c.prices))), ceiling: providerCeilingUsd(PRICES.skus.deliver_sms_us!, "twilio") },
      { name: "voice", max: Math.max(0, ...prices(voice.outbound_prefix_prices)), ceiling: providerCeilingUsd(PRICES.skus.deliver_voice_us!, "twilio") },
    ];
    await env.CACHE.put("twilio:us:sms:max_usd", String(checks[0]!.max));
    await env.CACHE.put("twilio:us:voice:max_usd", String(checks[1]!.max));
    const bad = checks.filter((c) => c.max === 0 || c.max > c.ceiling);
    if (bad.length) {
      const why = bad.map((c) => (c.max === 0 ? `twilio US ${c.name} price unknown` : `twilio US ${c.name} ${c.max} > ${c.ceiling.toFixed(5)}`)).join("; ");
      await env.CACHE.put(CIRCUIT_KEY, `open: ${why}`, { expirationTtl: 2 * 86_400 });
    } else {
      const existing = await env.CACHE.get(CIRCUIT_KEY);
      if (existing && !existing.includes("provider spend divergence")) await env.CACHE.delete(CIRCUIT_KEY);
    }
  } catch (e) {
    // Leave the circuit as it was; an open one expires after two days without a successful check.
    console.error("twilio repricing failed", e);
  }
}

/**
 * Compares Twilio's reported spend for the prior UTC day against settled metered revenue in
 * ledger_journal (PLAN §8). If provider spend exceeds what our minimum margin allows, trips the
 * global telephony circuit breaker so SMS and voice stop until investigated.
 */
export async function checkProviderDivergence(env: Env, now: number): Promise<{ tripped: boolean; twilioMicros: number; revenueMicros: number } | null> {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return null;
  const base = (env.TWILIO_API_BASE || "https://api.twilio.com").replace(/\/+$/, "");
  const headers = { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` };
  try {
    const r = await fetch(`${base}/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Usage/Records/Yesterday.json`, { headers });
    if (!r.ok) throw new Error(`twilio usage HTTP ${r.status}`);
    const data = (await r.json()) as { usage_records?: { category?: string; price?: string | number }[] };
    const records = data.usage_records ?? [];
    // Prefer metered usage categories (excluding fixed monthly fees like phonenumbers / 10DLC);
    // fall back to totalprice (minus any reported phonenumbers/fixed fees) when specific categories aren't listed.
    const topMetered = records.filter((u) => /^(sms|mms|calls|whatsapp)$/.test(u.category ?? ""));
    const subMetered = records.filter((u) => /^(sms|mms|calls|whatsapp)-/.test(u.category ?? ""));
    const meteredUsd = (topMetered.length ? topMetered : subMetered).reduce((n, u) => n + Math.max(0, Number(u.price ?? 0)), 0);
    const fixedUsd = records.filter((u) => /^phonenumbers/.test(u.category ?? "")).reduce((n, u) => n + Math.max(0, Number(u.price ?? 0)), 0);
    const totalPriceUsd = records.filter((u) => u.category === "totalprice").reduce((n, u) => n + Math.max(0, Number(u.price ?? 0)), 0);
    const totalUsd = (topMetered.length || subMetered.length) ? meteredUsd : Math.max(0, totalPriceUsd - fixedUsd);
    const twilioMicros = Math.round(totalUsd * 1e6);

    const todayStart = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const yestStart = todayStart - 86_400_000;
    // In ledger_journal: charge and reserve are -amount and settle/release is +released, so SUM(-amount) is net charged.
    // Attribute each settle row to its corresponding reserve row's sku metadata so non-telephony settlements/releases
    // and email verification charges cannot skew telephony revenue.
    const row = await env.DB.prepare(
      `WITH tagged AS (
         SELECT j.amount,
                COALESCE(
                  (SELECT r.meta FROM ledger_journal r WHERE r.account_id = j.account_id AND r.ref = j.ref AND r.kind = 'reserve' LIMIT 1),
                  j.meta
                ) AS sku_meta
           FROM ledger_journal j
          WHERE j.time >= ? AND j.time < ? AND j.kind IN ('charge', 'reserve', 'settle')
            AND (j.ref LIKE 'dlv:%' OR j.ref LIKE 'verify:%' OR j.ref LIKE 'test:%' OR j.ref LIKE 'insms:%')
       )
       SELECT COALESCE(SUM(-amount), 0) AS net
         FROM tagged
        WHERE sku_meta IS NULL
           OR sku_meta NOT LIKE 'sku=%'
           OR sku_meta LIKE 'sku=deliver_sms%'
           OR sku_meta LIKE 'sku=deliver_mms%'
           OR sku_meta LIKE 'sku=deliver_voice%'
           OR sku_meta LIKE 'sku=deliver_whatsapp%'
           OR sku_meta LIKE 'sku=inbound_sms%'
           OR sku_meta LIKE 'sku=inbound_mms%'
           OR sku_meta LIKE 'sku=inbound_whatsapp%'`,
    ).bind(yestStart, todayStart).first<{ net: number }>();
    const revenueMicros = Math.max(0, Number(row?.net ?? 0));

    const maxAllowedSpend = revenueMicros * (1 - PRICES.min_margin);
    if (twilioMicros > DIVERGENCE_NOISE_MICROS && twilioMicros > maxAllowedSpend) {
      const reason = `provider spend divergence (twilio $${(twilioMicros / 1e6).toFixed(2)} vs metered $${(revenueMicros / 1e6).toFixed(2)})`;
      await env.CACHE.put(CIRCUIT_KEY, `open: ${reason}`, { expirationTtl: 2 * 86_400 });
      emitMetric(env, { accountId: "system", event: "circuit", transport: "sms", outcome: "divergence", detail: reason, revenueMicros, providerCostMicros: twilioMicros });
      return { tripped: true, twilioMicros, revenueMicros };
    }
    return { tripped: false, twilioMicros, revenueMicros };
  } catch (e) {
    console.error("provider divergence check failed", e);
    return null;
  }
}

/** A provider price above this per SMS segment or call minute is treated as unpriced (toll-fraud guard). */
export const MAX_PROVIDER_USD = 0.5;

/**
 * Prices every opt-in country outside the US from Twilio's live prices (PLAN §8, rule 5): the
 * highest current outbound SMS price and voice prefix price for the country, marked up with the
 * `deliver_*_intl` SKUs. Countries Twilio can't price (or prices absurdly) are left out, and
 * left-out destinations are rejected. The table expires after three days without a refresh.
 */
export async function repriceDestinations(env: Env, now: number) {
  if (!env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN) return;
  const headers = { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}` };
  const get = async <T>(path: string): Promise<T | null> => {
    try {
      const r = await fetch(`https://pricing.twilio.com/v2/${path}`, { headers });
      return r.ok ? ((await r.json()) as T) : null;
    } catch {
      return null;
    }
  };
  const nums = (xs: { current_price?: string }[] | undefined) => (xs ?? []).map((p) => Number(p.current_price ?? 0)).filter((n) => Number.isFinite(n) && n > 0);
  const perTier = (sku: string, usd: number) => {
    if (!(usd > 0 && usd <= MAX_PROVIDER_USD)) return undefined;
    const out: Record<string, number> = {};
    for (const t of PRICES.tiers) {
      const p = livePriceMicros(PRICES, sku, "twilio", usd, t.id);
      if (p === null) return undefined;
      out[t.id] = p;
    }
    return out;
  };
  const table: DestinationPrices = { updated_at: now, countries: {} };
  let reached = 0;
  const isos = Object.keys(INTL_COUNTRIES);
  for (let i = 0; i < isos.length; i += 6) {
    const batch = isos.slice(i, i + 6);
    await Promise.all(batch.map(async (iso) => {
      const [sms, voice] = await Promise.all([
        get<{ outbound_sms_prices?: { prices?: { current_price?: string }[] }[] }>(`Messaging/Countries/${iso}`),
        get<{ outbound_prefix_prices?: { current_price?: string }[] }>(`Voice/Countries/${iso}`),
      ]);
      if (sms || voice) reached++;
      const smsUsd = Math.max(0, ...(sms?.outbound_sms_prices ?? []).flatMap((c) => nums(c.prices)));
      const voiceUsd = Math.max(0, ...nums(voice?.outbound_prefix_prices));
      const entry = { sms: perTier("deliver_sms_intl", smsUsd), voice: perTier("deliver_voice_intl", voiceUsd), provider_usd: { sms: smsUsd || undefined, voice: voiceUsd || undefined } };
      if (entry.sms || entry.voice) table.countries[iso] = entry;
    }));
  }
  // Twilio unreachable: keep yesterday's table until it expires rather than replacing it with nothing.
  if (!reached) return;
  await env.CACHE.put(DEST_PRICES_KEY, JSON.stringify(table), { expirationTtl: 3 * 86_400 });
}

export async function deleteExpiredFiles(env: Env, now: number) {
  if (!env.FILES) return;
  for (let round = 0; round < 50; round++) {
    const { results } = await env.DB.prepare("SELECT id FROM files WHERE expires < ? LIMIT 1000").bind(Math.floor(now / 1000)).all<{ id: string }>();
    if (!results.length) return;
    await deleteR2Files(env.FILES, results.map((r) => r.id));
    await env.DB.batch(results.map((r) => env.DB.prepare("DELETE FROM files WHERE id = ?").bind(r.id)));
    if (results.length < 1000) return;
  }
}
