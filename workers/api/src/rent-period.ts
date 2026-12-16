// Rent billing period (device-based-auth B11 J5 pricing audit; PRINCIPLES.md §4.1.3).
// A rent settle + next-period hold writes ~18–20 rows (~20 µ$), more than a single device's
// weekly rent, so rent is reserved in advance for each period (default 7 days, RENT_PERIOD_DAYS)
// and extended when daily rent is small so each cycle bills at least RENT_MIN_BILL_MICROS (100 µ$,
// capped at 365 days), then settled at period end for exact days (releasing unused holds).
import type { Env } from "./types.ts";

export const DAY_MS = 86_400_000;
/** Default minimum rent bill (µ$) per hold/settle cycle (TASKS.md ^rent-billing-ledger-writes). */
export const DEFAULT_RENT_MIN_BILL_MICROS = 100;
/** Upper bound on an extended rent period (days). */
export const MAX_RENT_PERIOD_DAYS = 365;

/** Days per bill: 7 unless RENT_PERIOD_DAYS (an integer 1–31) says otherwise. */
export function rentPeriodDays(env: Pick<Env, "RENT_PERIOD_DAYS">): number {
  const n = Number(env.RENT_PERIOD_DAYS ?? 7);
  return Number.isSafeInteger(n) && n >= 1 && n <= 31 ? n : 7;
}

/**
 * Minimum µ$ per rent cycle before extending past `rentPeriodDays`. Explicit daily mode
 * (`RENT_PERIOD_DAYS=1`) defaults to 0 unless `RENT_MIN_BILL_MICROS` is also set.
 */
export function rentMinBillMicros(env: Pick<Env, "RENT_PERIOD_DAYS" | "RENT_MIN_BILL_MICROS">): number {
  if (env.RENT_MIN_BILL_MICROS !== undefined) {
    const n = Number(env.RENT_MIN_BILL_MICROS);
    return Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_RENT_MIN_BILL_MICROS;
  }
  return rentPeriodDays(env) === 1 ? 0 : DEFAULT_RENT_MIN_BILL_MICROS;
}

/**
 * Effective rent period in days: at least `basePeriod`, extended so a period's expected rent
 * reaches `minBillMicros` (capped at MAX_RENT_PERIOD_DAYS), keeping ledger writes below rent.
 */
export function effectiveRentPeriodDays(basePeriod: number, dailyNanos: number, minBillMicros: number): number {
  if (minBillMicros <= 0 || dailyNanos <= 0) return basePeriod;
  const needed = Math.ceil((minBillMicros * 1000) / dailyNanos);
  return Math.max(basePeriod, Math.min(MAX_RENT_PERIOD_DAYS, needed));
}

/** When the last bill ran; never billed (NULL) means the old daily run billed through yesterday. */
export const billedThrough = (value: number | null | undefined, now: number) => value ?? now - DAY_MS;

/** Whole days due since the last bill (the cron runs daily at a fixed time). */
export const daysDue = (since: number, now: number) => Math.max(0, Math.round((now - since) / DAY_MS));

/**
 * SQL for one row's billable days: a unit started after the last bill pays only from its start
 * (at least one day once it exists, as the daily schedule did), never more than the period due.
 */
export const unitDaysSql = (column: string) => `MIN(?1, MAX(1, CAST(((?2 - MAX(${column}, ?3)) + 86399999) / 86400000 AS INTEGER)))`;
