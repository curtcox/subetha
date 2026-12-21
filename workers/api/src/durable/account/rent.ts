// AccountDO operations: rent holds and topic credit leases.
import { type Caps, type ReserveResult } from "../../ledger.ts";
import type { AccountDO } from "../account.ts";
import { drawMeta } from "./model.ts";
import * as charges from "./charges.ts";
import * as tally from "./tally.ts";

/**
 * Reserves (or tops up) an advance rent hold for the current billing period (PRINCIPLES.md §4.1.3).
 * Bypasses account pause/caps like rent charges so funded paused accounts are never frozen.
 */
export async function ensureRentHold(ado: AccountDO, amount: number, holdRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
  return tally.money(ado, () => ensureRentHoldUnlocked(ado, amount, holdRef, tokenId, caps, meta));
}

async function ensureRentHoldUnlocked(ado: AccountDO, amount: number, holdRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
  if (amount <= 0) return { ok: true, available: await ado.spendable() };
  const cur = ado.store.getReservation(holdRef);
  const delta = Math.max(0, amount - (cur?.amount ?? 0));
  if (delta === 0) return { ok: true, available: await ado.spendable(), duplicate: true };
  if (!(await tally.fund(ado, delta))) return ado.insufficient(delta);
  const r = ado.tx(() => ado.ledger.ensureReservation(amount, holdRef, { tokenId, caps, meta }));
  if (!r.ok) {
    await tally.drain(ado);
    return r;
  }
  const available = await ado.spendable();
  await ado.watchLow(available);
  return { ...r, available };
}

/**
 * Settles a period's rent out of its advance hold (releasing any unused remainder back to
 * available), or charges directly when no prior hold exists. Idempotent by `chargeRef`.
 */
export async function settleRentHold(ado: AccountDO, holdRef: string, actual: number, chargeRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
  return tally.money(ado, async () => {
    if (ado.store.hasRef(`charge:${chargeRef}`)) return { ok: true, available: await ado.spendable(), duplicate: true };
    const cur = ado.store.getReservation(holdRef);
    if (!cur) return actual ? charges.chargeUnlocked(ado, actual, chargeRef, tokenId, caps, true, meta, true) : { ok: true, available: await ado.spendable() };
    if (actual > cur.amount) {
      const topped = await ensureRentHoldUnlocked(ado, actual, holdRef, tokenId, caps, meta);
      if (!topped.ok) return topped;
    }
    const out = ado.tx(() => {
      const res = ado.ledger.settle(holdRef, actual);
      ado.store.addRef(`charge:${chargeRef}`);
      return res;
    });
    if (out.released > 0) await tally.drain(ado);
    const available = await ado.spendable();
    await ado.watchLow(available);
    return { ok: true, available };
  });
}

export async function releaseRentHold(ado: AccountDO, holdRef: string): Promise<number> {
  return charges.release(ado, holdRef);
}

export async function lease(ado: AccountDO, min: number, max: number, ref: string): Promise<{ granted: number; shortfall?: number; reason?: "paused" | "account_daily" | "account_monthly" | "insufficient_balance" }> {
  return tally.money(ado, async () => {
    const c = await charges.getControls(ado);
    if (c.paused) return { granted: 0, shortfall: min, reason: "paused" };
    const nowIso = new Date().toISOString();
    if (c.dailyCapMicros != null) {
      const left = c.dailyCapMicros - ado.store.getSpend("a", nowIso.slice(0, 10));
      if (left < min) return { granted: 0, shortfall: min - Math.max(0, left), reason: "account_daily" };
      max = Math.min(max, left);
    }
    if (c.monthlyCapMicros != null) {
      const left = c.monthlyCapMicros - ado.store.getSpend("a", nowIso.slice(0, 7));
      if (left < min) return { granted: 0, shortfall: min - Math.max(0, left), reason: "account_monthly" };
      max = Math.min(max, left);
    }
    // As much of `max` as tally covers, and at least `min`.
    const d = (await ado.draw(max)) ?? (await ado.draw(min));
    if (!d) return { granted: 0, shortfall: Math.max(0, min - ado.ledger.available), reason: "insufficient_balance" };
    const r = await tally.record(ado, d, () => ado.ledger.lease(min, max, ref, { meta: drawMeta(d), funded: d.micros }));
    if (r.granted === 0) {
      await tally.undraw(ado, d);
      return { ...r, reason: "insufficient_balance" };
    }
    // Publishes paid from leases must still raise balance.low, as a direct charge does.
    await ado.watchLow(await ado.spendable());
    return r;
  });
}

export async function returnLease(ado: AccountDO, ref: string, unused: number, meta?: string) {
  return tally.money(ado, async () => {
    const out = ado.tx(() => ado.ledger.returnLease(ref, unused, meta));
    await tally.drain(ado);
    return out;
  });
}
