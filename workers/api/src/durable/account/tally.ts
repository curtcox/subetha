// AccountDO operations on tally (PLAN §7): moving the balance there, drawing what an action needs
// from the payer's allowance, and giving back what is left.
import { payerOf, serviceCredit } from "../../tally.ts";
import type { AccountDO } from "../account.ts";
import { PAYER_TTL_MS, type PendingCredit, type Draw } from "./model.ts";

// Money (tally): the AccountDO's local Ledger keeps subetha's caps, reservations, topic leases and
// history. Its `available` is only a small pool: before an action, `draw` takes what the action
// needs from the payer's subetha allowance in tally (a metered charge), recorded on the action's own entry, and after it `drain`
// gives anything left back (a meter refund of unsettled use, else tally's service credit). So the
// user's money stays in tally, and what subetha spent settles there in batches from the alarm.

/**
 * Once per account, when it first runs on tally: the balance it held here (spendable plus
 * reserved) is set aside as `pre_tally_micros`, for the operator to carry into tally as an
 * opening entry (tally T16). It leaves the pool, and what was reserved then is absorbed as it
 * comes back, so none of it is credited to tally twice.
 */
export async function moveToTally(ado: AccountDO) {
  if (await ado.ctx.storage.get<boolean>("tally_moved")) return;
  const spendable = ado.ledger.available, reserved = ado.ledger.reserved;
  ado.ctx.storage.transactionSync(() => {
    if (spendable > 0) ado.ledger.adjust(-spendable, "tally-move", "set aside for a tally opening entry");
  });
  await ado.ctx.storage.put({ tally_moved: true, pre_tally_micros: spendable + reserved, pre_tally_outstanding: reserved });
}

/** What the account held before money moved to tally (for the operator's opening entry). */
export async function preTally(ado: AccountDO): Promise<number> {
  return (await ado.ctx.storage.get<number>("pre_tally_micros")) ?? 0;
}

/** A tally round trip yields to other RPCs. Keep funding, local spending and refunds together. */
export function money<T>(ado: AccountDO, fn: () => Promise<T>): Promise<T> {
  const run = ado.moneyTail.then(fn);
  ado.moneyTail = run.then(() => {}, () => {});
  return run;
}

/** The tally account paying for this one (its linked DBA account), or null. */
export async function currentPayer(ado: AccountDO): Promise<string | null> {
  if (ado.payerCache && Date.now() - ado.payerCache.at < PAYER_TTL_MS) return ado.payerCache.account;
  const id = await ado.ctx.storage.get<string>("account_id");
  const account = id ? await payerOf(ado.env, id) : null;
  ado.payerCache = { at: Date.now(), account };
  return account;
}

/**
 * The account is about to link or unlink devicebasedauth.org (`before`), or just did. Before,
 * what the pool holds goes back to the paying identity; after, the cached payer is forgotten.
 * Either way what was used is settled with that identity, so whoever spends from it next finds the
 * right allowance. False when tally couldn't be told yet (the alarm goes on trying).
 */
export async function payerChanged(ado: AccountDO, before = false): Promise<boolean> {
  return money(ado, async () => {
    const settled = before ? await settleUp(ado) : await settleWith(ado, await lastPayer(ado));
    ado.payerCache = null;
    if (!before) await sendCredits(ado); // Sale credit that waited for someone to pay.
    return settled;
  });
}

/** Settles what was used and gives back what isn't: nothing of the payer's is held here but reservations. */
export function release(ado: AccountDO): Promise<{ settled: boolean; reserved: number }> {
  return money(ado, async () => ({ settled: await settleUp(ado), reserved: ado.ledger.reserved }));
}

async function settleUp(ado: AccountDO): Promise<boolean> {
  await drain(ado);
  const payer = await currentPayer(ado);
  if (payer) await ado.ctx.storage.put("last_payer", payer);
  return settleWith(ado, payer);
}

/** Asking tally first says whether the person is waiting to take money out, which the settlement then allows. */
async function settleWith(ado: AccountDO, payer: string | null): Promise<boolean> {
  if (!payer) return true;
  const asked = await ado.meter.refresh(payer);
  const { next_at } = await ado.meter.flush(payer);
  if (next_at !== null) await ado.scheduleAlarmAt(next_at);
  const s = await ado.meter.state(payer);
  return asked.ok && s.consumed_microdollars + s.settling_microdollars === 0;
}

/** Who paid before the account's link went: a reservation that ends later still goes back to them. */
const lastPayer = async (ado: AccountDO) => (await ado.ctx.storage.get<string>("last_payer")) ?? null;

/**
 * Takes from tally what the pool lacks of `need` µ$. Null when tally refuses or no one pays. The
 * caller records it on the action's own ledger entry, or gives it back with `undraw`.
 */
export async function draw(ado: AccountDO, need: number): Promise<Draw | null> {
  const short = need - ado.ledger.available;
  if (short <= 0) return { micros: 0 };
  const payer = await currentPayer(ado);
  if (!payer) return null;
  const r = await ado.meter.authorize(payer, short);
  if (!r.ok) return null;
  if (ado.store.getSpend("first_topup_at", "ms") === 0) ado.store.addSpend("first_topup_at", "ms", Date.now());
  if (r.flush_at != null) await ado.scheduleAlarmAt(r.flush_at);
  return { micros: short, payer };
}

/** Records the action `d` was drawn for; an unexpected error gives the money back first. */
export async function record<T>(ado: AccountDO, d: Draw, fn: () => T): Promise<T> {
  try { return ado.tx(fn); } catch (e) { await undraw(ado, d); throw e; }
}

/** The action `d` was drawn for didn't happen: into the pool, and from there back to tally. */
export async function undraw(ado: AccountDO, d: Draw): Promise<void> {
  toPool(ado, d);
  await drain(ado);
}

function toPool(ado: AccountDO, d: Draw) {
  if (d.micros > 0) ado.ctx.storage.transactionSync(() => ado.ledger.topup(d.micros, `tally:${crypto.randomUUID()}`, `tally payer=${d.payer}`));
}

/** Brings the local pool up to `need` µ$ from tally. False when tally refuses or no one pays. */
export async function fund(ado: AccountDO, need: number): Promise<boolean> {
  const d = await ado.draw(need);
  if (d) toPool(ado, d);
  return d !== null;
}

/**
 * Gives what is left in the pool back to tally: unsettled use first (a local meter refund), the
 * rest by service credit into the payer's subetha allowance. What tally refuses comes back to
 * the pool, still spendable here, and the alarm tries again.
 */
export async function drain(ado: AccountDO): Promise<void> {
  // Reservations and topic leases from before the move come back here; they are in the opening.
  const outstanding = (await ado.ctx.storage.get<number>("pre_tally_outstanding")) ?? 0;
  if (outstanding > 0 && ado.ledger.available > 0) {
    const take = Math.min(outstanding, ado.ledger.available);
    ado.ctx.storage.transactionSync(() => ado.ledger.adjust(-take, `tally-move:${crypto.randomUUID()}`, "pre-tally reservation returned; in the opening entry"));
    await ado.ctx.storage.put("pre_tally_outstanding", outstanding - take);
  }
  const extra = ado.ledger.available;
  const account = extra > 0 ? (await currentPayer(ado)) ?? (await lastPayer(ado)) : null;
  if (!account) return sendCredits(ado);
  const r = await ado.meter.refund(account, extra);
  if (r.refunded_microdollars > 0) ado.ctx.storage.transactionSync(() => ado.ledger.adjust(-r.refunded_microdollars, `tally-return:${crypto.randomUUID()}`, "returned to tally"));
  const rest = r.remainder_microdollars;
  if (rest > 0) {
    // Out of the pool, and recorded with its key, before the network call: nothing here spends
    // it, and a retry reuses the key, so tally credits it once.
    const ref = crypto.randomUUID();
    const id = (await ado.ctx.storage.get<string>("account_id")) ?? "unknown";
    const pending: PendingCredit = { account, amount: rest, key: `subetha-return-${id}-${ref}` };
    ado.ctx.storage.transactionSync(() => ado.ledger.adjust(-rest, `tally-credit:${ref}`, "returned to tally by service credit"));
    await ado.ctx.storage.put(`credit_pending:${ref}`, pending);
  }
  await sendCredits(ado);
}

/**
 * Sends the service credits waiting in storage. Applied: done. Refused (tally answered and posted
 * nothing): back into the pool, spendable here, for a later drain. No answer: kept with its key
 * for the alarm to send again. Spend-only credit never enters the pool, since what leaves the pool
 * is ordinary credit: refused, it waits too (the buyer's charge may not have settled in tally yet).
 */
export async function sendCredits(ado: AccountDO): Promise<void> {
  const pending = await ado.ctx.storage.list<PendingCredit>({ prefix: "credit_pending:" });
  let refreshed = false, retry = false;
  for (const [k, c] of pending) {
    const account = c.account ?? (await currentPayer(ado));
    if (!account) continue;
    const r = await serviceCredit(ado.env, account, c.amount, c.key, c.reason ?? "subetha: credit returned to the allowance", c.spend_only);
    if (r === "refused" && c.spend_only) { retry = true; continue; }
    if (r === "unknown") { retry = true; continue; }
    if (r === "refused") ado.ctx.storage.transactionSync(() => ado.ledger.adjust(c.amount, `tally-credit-refused:${k.slice("credit_pending:".length)}`, "service credit refused; kept here"));
    await ado.ctx.storage.delete(k);
    // The allowance grew in tally; the meter's copy of it is stale until it asks again.
    if (r === "ok" && !refreshed) { refreshed = true; await ado.meter.refresh(account).catch(() => {}); }
    if (r === "refused") retry = true;
  }
  if (retry) await ado.scheduleAlarmAt(Date.now() + 60_000);
}

export interface HandOver { ref: string; pool: number; credits: [string, PendingCredit][] }

/**
 * Takes out what the pool holds, and sale credit still to be sent, when no one pays for the account:
 * otherwise it all goes back to who does. Remembered by `ref`, so asking again answers the same.
 */
export async function handOver(ado: AccountDO, ref: string): Promise<HandOver> {
  return money(ado, async () => {
    await drain(ado);
    const key = `handed_over:${ref}`, before = await ado.ctx.storage.get<HandOver>(key);
    if (before) return before;
    const out: HandOver = { ref, pool: 0, credits: [] };
    if (!(await currentPayer(ado))) {
      out.credits = [...(await ado.ctx.storage.list<PendingCredit>({ prefix: "credit_pending:" }))].filter(([, c]) => c.account === null);
      out.pool = Math.max(0, ado.ledger.available);
    }
    await ado.ctx.storage.transaction(async (tx) => {
      if (out.pool) ado.ledger.adjust(-out.pool, ref, "account brought into another");
      for (const [k] of out.credits) await tx.delete(k);
      await tx.put(key, out);
    });
    return out;
  });
}

export async function takeOver(ado: AccountDO, from: HandOver): Promise<void> {
  return money(ado, async () => {
    if (await ado.ctx.storage.get(`taken_over:${from.ref}`)) return;
    await ado.ctx.storage.transaction(async (tx) => {
      if (from.pool) ado.ledger.adjust(from.pool, from.ref, "from an account brought into this one");
      for (const [k, c] of from.credits) await tx.put(k, c);
      await tx.put(`taken_over:${from.ref}`, true);
    });
    await sendCredits(ado);
  });
}
