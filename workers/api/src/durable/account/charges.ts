// AccountDO operations: the account's controls (kill switch, caps), and charging, reserving,
// settling and releasing.
import { type Caps, type ReserveResult } from "../../ledger.ts";
import type { AccountDO } from "../account.ts";
import { HOLD_DAYS, TELEPHONY_HOLD_CAP_MICROS, drawMeta, PAUSED } from "./model.ts";
import * as tally from "./tally.ts";

export async function setControls(ado: AccountDO, c: { paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null }): Promise<void> {
  const normalized = { paused: c.paused, dailyCapMicros: c.dailyCapMicros, monthlyCapMicros: c.monthlyCapMicros ?? null };
  await ado.ctx.storage.put("controls", normalized);
  ado.controls = normalized;
}

export async function getControls(ado: AccountDO) {
  ado.controls ??= (await ado.ctx.storage.get<{ paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null }>("controls")) ?? { paused: false, dailyCapMicros: null, monthlyCapMicros: null };
  return ado.controls;
}

async function withControls(ado: AccountDO, caps: Caps): Promise<Caps | null> {
  const c = await getControls(ado);
  if (c.paused) return null;
  return { ...caps, accountDaily: c.dailyCapMicros ?? caps.accountDaily, accountMonthly: c.monthlyCapMicros ?? caps.accountMonthly };
}

export async function charge(ado: AccountDO, amount: number, ref: string, tokenId: string | null, caps: Caps, once = false, meta?: string, bypassControls = false): Promise<ReserveResult> {
  return tally.money(ado, () => chargeUnlocked(ado, amount, ref, tokenId, caps, once, meta, bypassControls));
}

export async function chargeUnlocked(ado: AccountDO, amount: number, ref: string, tokenId: string | null, caps: Caps, once = false, meta?: string, bypassControls = false): Promise<ReserveResult> {
  const c = bypassControls ? caps : await withControls(ado, caps);
  if (!c) return PAUSED;
  if (once && ado.store.hasRef(`charge:${ref}`)) return { ok: true, available: ado.ledger.available, duplicate: true };
  const d = await ado.draw(amount);
  if (!d) return ado.insufficient(amount);
  const r = await tally.record(ado, d, () => ado.ledger.charge(amount, ref, { tokenId, caps: c, once, meta: drawMeta(d, meta), funded: d.micros }));
  if (!r.ok) await tally.undraw(ado, d);
  if (!r.ok) return r;
  const available = await ado.spendable();
  await ado.watchLow(available);
  return { ...r, available };
}

/**
 * Reserve before acting. Category "telephony" (SMS/voice) is subject to the new-funds hold:
 * until the first top-up is HOLD_DAYS old, total telephony spend is capped (PLAN §8).
 */
export async function reserve(ado: AccountDO, amount: number, ref: string, tokenId: string | null, caps: Caps, category: "telephony" | null = null, meta?: string): Promise<ReserveResult> {
  return tally.money(ado, async () => {
    const withCtl = await withControls(ado, caps);
    if (!withCtl) return PAUSED;
    caps = withCtl;
    const d = await ado.draw(amount);
    if (!d) return ado.insufficient(amount);
    const r = await tally.record(ado, d, () => {
      if (category === "telephony") {
        const first = ado.store.getSpend("first_topup_at", "ms");
        const young = first === 0 || Date.now() - first < HOLD_DAYS * 86_400_000;
        const spent = ado.store.getSpend("telephony", "total");
        if (young && spent + amount > TELEPHONY_HOLD_CAP_MICROS) {
          return { ok: false, code: "spend_cap_exceeded", cap: "account_daily", remaining: Math.max(0, TELEPHONY_HOLD_CAP_MICROS - spent) } as ReserveResult;
        }
      }
      const r = ado.ledger.reserve(amount, ref, { tokenId, caps, meta: drawMeta(d, meta), funded: d.micros });
      if (r.ok && category === "telephony") {
        ado.store.putTelephonyRef(ref, amount);
        ado.store.addSpend("telephony", "total", amount);
      }
      return r;
    });
    if (!r.ok) await tally.undraw(ado, d);
    if (!r.ok) return r;
    const available = await ado.spendable();
    await ado.watchLow(available);
    return { ...r, available };
  });
}

/** Did the once-only charge `ref` go through? (A purchase interrupted between paying and delivering.) */
export async function hasCharge(ado: AccountDO, ref: string): Promise<boolean> {
  return ado.store.hasRef(`charge:${ref}`);
}

export async function trackTokenSpend(ado: AccountDO, tokenId: string, amount: number, caps: Caps): Promise<ReserveResult> {
  return ado.tx(() => ado.ledger.trackTokenSpend(tokenId, amount, caps));
}

export async function refundTokenSpend(ado: AccountDO, tokenId: string, amount: number): Promise<void> {
  ado.tx(() => ado.ledger.refundTokenSpend(tokenId, amount));
}

export async function settle(ado: AccountDO, ref: string, actual: number) {
  return tally.money(ado, async () => {
    const out = ado.tx(() => {
      const res = ado.ledger.settle(ref, actual);
      const tel = ado.store.takeTelephonyRef(ref);
      if (tel !== null && res.released > 0) {
        const back = Math.min(res.released, ado.store.getSpend("telephony", "total"));
        if (back > 0) ado.store.addSpend("telephony", "total", -back);
      }
      return res;
    });
    if (out.released > 0) await tally.drain(ado);
    return out;
  });
}

export async function release(ado: AccountDO, ref: string) {
  return tally.money(ado, async () => {
    const out = ado.tx(() => {
      const released = ado.ledger.release(ref);
      const tel = ado.store.takeTelephonyRef(ref);
      if (tel !== null && released > 0) {
        const back = Math.min(released, ado.store.getSpend("telephony", "total"));
        if (back > 0) ado.store.addSpend("telephony", "total", -back);
      }
      return released;
    });
    if (out > 0) await tally.drain(ado);
    return out;
  });
}
