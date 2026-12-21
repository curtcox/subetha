// AccountDO operations on the ledger's history: adjustments and sale credits, entries and usage,
// and the alarm that settles with tally and journals entries to D1.
import { type Entry } from "../../ledger.ts";
import { aggregateUsage, type RefRow, type Usage } from "../../usage.ts";
import type { AccountDO } from "../account.ts";
import { type PendingCredit } from "./model.ts";
import * as tally from "./tally.ts";

/**
 * A correction outside an action. A positive amount gives money back (an unclaimed invite, a
 * joiner's invite credit): it goes to the payer in tally. A negative one takes money, at most
 * what the account has.
 */
export async function adjust(ado: AccountDO, amount: number, ref: string, reason: string) {
  return tally.money(ado, async () => {
    if (amount < 0) await tally.fund(ado, Math.min(-amount, await ado.spendable()));
    const out = ado.tx(() => ado.ledger.adjust(amount, ref, reason));
    if (amount > 0) await tally.drain(ado);
    return out;
  });
}

/**
 * Pays this account for something it sold: credit it can spend here but never take out of tally
 * (tally T30; terms §2.1). It goes straight to the allowance under the sale's own key instead of
 * through the pool. Repeating a `ref` credits nothing more.
 */
export async function creditSale(ado: AccountDO, amount: number, ref: string, reason: string): Promise<void> {
  return tally.money(ado, async () => {
    const account = await tally.currentPayer(ado);
    const applied = ado.tx(() => {
      const out = ado.ledger.adjust(amount, ref, reason);
      if (out.applied > 0) ado.ledger.adjust(-amount, `tally-credit:${ref}`, "paid into the tally allowance as spend-only credit");
      return out.applied;
    });
    if (applied > 0) await ado.ctx.storage.put(`credit_pending:${ref}`, { account, amount, key: `subetha-${ref}`, spend_only: true, reason } satisfies PendingCredit);
    await tally.sendCredits(ado);
  });
}

export async function entries(ado: AccountDO, afterSeq = 0, limit = 100): Promise<Entry[]> {
  return ado.ctx.storage.sql
    .exec("SELECT * FROM entries WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, Math.min(limit, 1000))
    .toArray()
    .map((e) => ({ ...(e as unknown as Entry), meta: (e.meta as string | null) ?? undefined }));
}

/** Spend by category and day for the last `days` UTC days (usage.ts). */
export async function usage(ado: AccountDO, days: number, nowMs = Date.now()): Promise<Usage> {
  // A week of margin before the window, so refs that started inside it keep their opening entry
  // even if they closed later; refs that started before it are dropped by aggregateUsage.
  const from = nowMs - (days + 7) * 86_400_000;
  const rows = ado.ctx.storage.sql.exec<RefRow>(
    `SELECT ref, MIN(time) AS start, SUM(amount) AS net,
            SUM(CASE WHEN kind IN ('charge', 'settle', 'lease_return') THEN 1 ELSE 0 END) AS closed,
            MAX(CASE WHEN kind IN ('charge', 'reserve', 'lease_return') THEN meta END) AS meta
       FROM entries WHERE seq >= ? AND time >= ? AND kind IN ('charge', 'reserve', 'settle', 'lease', 'lease_return')
      GROUP BY ref`, ado.store.seqAt(from - 60_000), from).toArray();
  return aggregateUsage(rows, nowMs, days);
}

/** Journals new ledger entries to D1 (nightly reconciliation compares this to Stripe). */
export async function alarm(ado: AccountDO) {
  await tally.money(ado, async () => {
    sweepStaleReservations(ado, Date.now());
    // Settle what this account spent here with tally once a batch is due, and give back what an
    // earlier service credit could not.
    try {
      await tally.drain(ado);
      const { next_at } = await ado.meter.flush();
      if (next_at != null) await ado.scheduleAlarmAt(Math.max(next_at, Date.now() + 1_000));
    } catch (e) {
      console.error("tally settlement retry", e);
      await ado.scheduleAlarmAt(Date.now() + 60_000);
    }
  });
  const accountId = (await ado.ctx.storage.get<string>("account_id")) ?? ado.ctx.id.toString();
  const journaled = (await ado.ctx.storage.get<number>("journaled_seq")) ?? 0;
  const batch = await entries(ado, journaled, 500);
  if (batch.length === 0) return;
  let failed = false;
  try {
    await ado.env.DB.batch(batch.map((e) =>
      ado.env.DB.prepare("INSERT OR IGNORE INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(accountId, e.seq, e.kind, e.amount, e.ref, e.available_after, e.reserved_after, e.time, e.meta ?? null)));
    await ado.ctx.storage.put("journaled_seq", batch[batch.length - 1]!.seq);
  } catch (err) {
    failed = true;
    console.error("journal failed", err);
  }
  if (failed) await ado.scheduleAlarmAt(Date.now() + 15_000);
  else if (batch.length === 500) await ado.scheduleAlarmAt(Date.now() + 1_000);
}

/** Delivery, guarded-voice, and test reservations older than a day are settled in full (the action may have happened). */
function sweepStaleReservations(ado: AccountDO, now: number) {
  const stale = ado.ctx.storage.sql.exec<{ ref: string; amount: number }>(
    "SELECT ref, amount FROM reservations WHERE time < ? AND (ref LIKE 'dlv:%' OR ref LIKE 'test:%' OR ref LIKE 'gv:%')",
    now - 86_400_000,
  ).toArray();
  for (const r of stale) {
    ado.tx(() => {
      ado.ledger.settle(r.ref, r.amount);
      ado.store.takeTelephonyRef(r.ref);
    });
  }
  if (ado.ctx.storage.sql.exec("SELECT 1 FROM reservations LIMIT 1").toArray().length) void ado.scheduleAlarmAt(now + 3_600_000);
}
