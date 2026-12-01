// Rent billing period (device-based-auth B11 J5 pricing audit). A ledger charge writes ~14 rows
// (~14 µ$), more than a device-day's rent, so rent is billed in arrears once a period (default 7
// days, RENT_PERIOD_DAYS) for exactly the days each device or endpoint existed since the last bill.
import type { Env } from "./types.ts";

export const DAY_MS = 86_400_000;

/** Days per bill: 7 unless RENT_PERIOD_DAYS (an integer 1–31) says otherwise. */
export function rentPeriodDays(env: Pick<Env, "RENT_PERIOD_DAYS">): number {
  const n = Number(env.RENT_PERIOD_DAYS ?? 7);
  return Number.isSafeInteger(n) && n >= 1 && n <= 31 ? n : 7;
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
