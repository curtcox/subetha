// Prepaid balance ledger (PLAN §7 "Balance safety", §8 rule 3). Pure logic over a synchronous
// store so it can run inside a Durable Object (SQLite) and in property tests (memory).
//
// Invariants:
//   - available ≥ 0 and reserved ≥ 0 at all times; nothing is ever billed after the fact.
//   - every money movement is an append-only entry; topups/adjusts are idempotent by ref.
//   - money drawn from tally for one action (`funded`) is recorded on that action's own entry, not
//     as a `topup` before it, and a fixed-price charge is one `charge` entry: every entry costs
//     rows to write. So available changes by an entry's amount plus what was drawn for it.

export type EntryKind = "topup" | "charge" | "reserve" | "settle" | "release" | "refund" | "adjust" | "lease" | "lease_return";

export interface Entry {
  seq: number;
  kind: EntryKind;
  amount: number; // µ$, signed effect on `available` (reserve/lease negative, release positive)
  ref: string;
  available_after: number;
  reserved_after: number;
  time: number;
  meta?: string;
}

export interface Reservation { ref: string; amount: number; tokenId: string | null; time: number }

export interface Caps {
  /** Per-token daily cap (µ$). */
  tokenDaily?: number | null;
  /** Per-token lifetime cap (µ$). */
  tokenTotal?: number | null;
  /** Account daily cap (µ$). */
  accountDaily?: number | null;
  /** Account monthly cap (µ$, UTC calendar month). */
  accountMonthly?: number | null;
}

export interface LedgerStore {
  getAvailable(): number;
  setAvailable(v: number): void;
  getReserved(): number;
  setReserved(v: number): void;
  getReservation(ref: string): Reservation | null;
  putReservation(r: Reservation): void;
  deleteReservation(ref: string): void;
  hasRef(ref: string): boolean;
  addRef(ref: string): void;
  appendEntry(e: Omit<Entry, "seq">): Entry;
  /** Spend already committed or reserved for a token/account key on a day ("YYYY-MM-DD") or "total". */
  getSpend(key: string, period: string): number;
  addSpend(key: string, period: string, delta: number): void;
  /** Adds to `key`'s current day and its longer period (a month, or "total") in one write. */
  addSpends(key: string, day: string, period: string, dayDelta: number, periodDelta: number): void;
}

export type ReserveResult =
  | { ok: true; available: number; duplicate?: boolean }
  | { ok: false; code: "insufficient_balance"; shortfall: number; available: number }
  | { ok: false; code: "spend_cap_exceeded"; cap: "token_daily" | "token_total" | "account_daily" | "account_monthly" | "account_paused"; remaining: number };

const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const month = (t: number) => new Date(t).toISOString().slice(0, 7);
const assertAmount = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`amount must be a non-negative integer µ$, got ${n}`);
};

export class Ledger {
  private readonly s: LedgerStore;
  private readonly now: () => number;
  constructor(store: LedgerStore, now: () => number = Date.now) {
    this.s = store;
    this.now = now;
  }

  get available() { return this.s.getAvailable(); }
  get reserved() { return this.s.getReserved(); }

  private entry(kind: EntryKind, amount: number, ref: string, meta?: string) {
    return this.s.appendEntry({ kind, amount, ref, available_after: this.s.getAvailable(), reserved_after: this.s.getReserved(), time: this.now(), meta });
  }

  /** Credit the account's pool (money drawn from tally, durable/account/tally.ts). Idempotent by ref. */
  topup(amount: number, ref: string, meta?: string): { applied: boolean; available: number } {
    assertAmount(amount);
    const key = `topup:${ref}`;
    if (this.s.hasRef(key)) return { applied: false, available: this.available };
    this.s.addRef(key);
    this.s.setAvailable(this.available + amount);
    this.entry("topup", amount, ref, meta);
    return { applied: true, available: this.available };
  }

  /** Balances are written only when they change: a write costs a row even if the value is the same. */
  private moveAvailable(delta: number) {
    if (delta) this.s.setAvailable(this.available + delta);
  }

  /**
   * Why `amount` can't be spent now, or null. `funded` is money already drawn from tally for this
   * action; a refusal leaves it out of the pool, so the caller must give it back.
   */
  private refusal(amount: number, funded: number, tokenId: string | null, caps: Caps): Exclude<ReserveResult, { ok: true }> | null {
    const today = day(this.now());
    if (tokenId) {
      if (caps.tokenDaily != null) {
        const spent = this.s.getSpend(`t:${tokenId}`, today);
        if (spent + amount > caps.tokenDaily) return { ok: false, code: "spend_cap_exceeded", cap: "token_daily", remaining: Math.max(0, caps.tokenDaily - spent) };
      }
      if (caps.tokenTotal != null) {
        const spent = this.s.getSpend(`t:${tokenId}`, "total");
        if (spent + amount > caps.tokenTotal) return { ok: false, code: "spend_cap_exceeded", cap: "token_total", remaining: Math.max(0, caps.tokenTotal - spent) };
      }
    }
    if (caps.accountDaily != null) {
      const spent = this.s.getSpend("a", today);
      if (spent + amount > caps.accountDaily) return { ok: false, code: "spend_cap_exceeded", cap: "account_daily", remaining: Math.max(0, caps.accountDaily - spent) };
    }
    if (caps.accountMonthly != null) {
      const spent = this.s.getSpend("a", month(this.now()));
      if (spent + amount > caps.accountMonthly) return { ok: false, code: "spend_cap_exceeded", cap: "account_monthly", remaining: Math.max(0, caps.accountMonthly - spent) };
    }
    const avail = this.available + funded;
    return amount > avail ? { ok: false, code: "insufficient_balance", shortfall: amount - avail, available: avail } : null;
  }

  /** Reserve worst-case cost before acting. */
  reserve(amount: number, ref: string, opts: { tokenId?: string | null; caps?: Caps; meta?: string; funded?: number } = {}): ReserveResult {
    const { tokenId = null, caps = {}, meta, funded = 0 } = opts;
    assertAmount(amount);
    assertAmount(funded);
    if (this.s.getReservation(ref)) throw new Error(`duplicate reservation ref ${ref}`);
    const no = this.refusal(amount, funded, tokenId, caps);
    if (no) return no;
    this.moveAvailable(funded - amount);
    this.s.setReserved(this.reserved + amount);
    this.s.putReservation({ ref, amount, tokenId, time: this.now() });
    this.addSpend(tokenId, amount);
    this.entry("reserve", -amount, ref, meta);
    return { ok: true, available: this.available };
  }

  /**
   * Ensures at least `amount` is reserved under `ref`, topping up an existing reservation if
   * needed (used for per-period advance rent holds; PRINCIPLES.md §4.1.3).
   */
  ensureReservation(amount: number, ref: string, opts: { tokenId?: string | null; caps?: Caps; meta?: string } = {}): ReserveResult {
    assertAmount(amount);
    const cur = this.s.getReservation(ref);
    if (!cur) return amount === 0 ? { ok: true, available: this.available } : this.reserve(amount, ref, opts);
    if (cur.amount >= amount) return { ok: true, available: this.available, duplicate: true };
    const delta = amount - cur.amount;
    const { tokenId = cur.tokenId, caps = {}, meta } = opts;
    const today = day(this.now());
    if (tokenId) {
      if (caps.tokenDaily != null) {
        const spent = this.s.getSpend(`t:${tokenId}`, today);
        if (spent + delta > caps.tokenDaily) return { ok: false, code: "spend_cap_exceeded", cap: "token_daily", remaining: Math.max(0, caps.tokenDaily - spent) };
      }
      if (caps.tokenTotal != null) {
        const spent = this.s.getSpend(`t:${tokenId}`, "total");
        if (spent + delta > caps.tokenTotal) return { ok: false, code: "spend_cap_exceeded", cap: "token_total", remaining: Math.max(0, caps.tokenTotal - spent) };
      }
    }
    if (caps.accountDaily != null) {
      const spent = this.s.getSpend("a", today);
      if (spent + delta > caps.accountDaily) return { ok: false, code: "spend_cap_exceeded", cap: "account_daily", remaining: Math.max(0, caps.accountDaily - spent) };
    }
    if (caps.accountMonthly != null) {
      const spent = this.s.getSpend("a", month(this.now()));
      if (spent + delta > caps.accountMonthly) return { ok: false, code: "spend_cap_exceeded", cap: "account_monthly", remaining: Math.max(0, caps.accountMonthly - spent) };
    }
    const avail = this.available;
    if (delta > avail) return { ok: false, code: "insufficient_balance", shortfall: delta - avail, available: avail };
    this.s.setAvailable(avail - delta);
    this.s.setReserved(this.reserved + delta);
    this.s.putReservation({ ref, amount, tokenId, time: cur.time });
    this.addSpend(tokenId, delta);
    this.entry("reserve", -delta, ref, meta);
    return { ok: true, available: this.available };
  }

  private addSpend(tokenId: string | null, delta: number) {
    const now = this.now();
    const today = day(now);
    this.s.addSpends("a", today, month(now), delta, delta);
    if (tokenId) this.s.addSpends(`t:${tokenId}`, today, "total", delta, delta);
  }

  /** Settle a reservation to its actual cost (≤ reserved); the rest is released. */
  settle(ref: string, actual: number): { charged: number; released: number } {
    assertAmount(actual);
    const r = this.s.getReservation(ref);
    // Already settled (e.g. a retried delivery job): settling twice is a no-op, never a charge.
    if (!r) return { charged: 0, released: 0 };
    const charged = Math.min(actual, r.amount);
    const released = r.amount - charged;
    this.s.deleteReservation(ref);
    this.s.setReserved(this.reserved - r.amount);
    this.moveAvailable(released);
    if (released) this.addSpend(r.tokenId, -released);
    this.entry("settle", released, ref, `charged=${charged}`);
    return { charged, released };
  }

  release(ref: string): number {
    return this.settle(ref, 0).released;
  }

  /**
   * A fixed-price action, paid in one entry: nothing is held, so there is nothing to settle. With `once`, a second charge with
   * the same ref is a no-op (used by metering jobs that may re-run).
   */
  charge(amount: number, ref: string, opts: { tokenId?: string | null; caps?: Caps; once?: boolean; meta?: string; funded?: number } = {}): ReserveResult {
    const { tokenId = null, caps = {}, meta, funded = 0 } = opts;
    assertAmount(amount);
    assertAmount(funded);
    if (opts.once) {
      if (this.s.hasRef(`charge:${ref}`)) return { ok: true, available: this.available, duplicate: true };
    }
    const no = this.refusal(amount, funded, tokenId, caps);
    if (no) return no;
    this.moveAvailable(funded - amount);
    this.addSpend(tokenId, amount);
    if (opts.once) this.s.addRef(`charge:${ref}`);
    this.entry("charge", -amount, ref, meta);
    return { ok: true, available: this.available };
  }

  /**
   * Count spend that moves through leases or owner reservations against a token's caps,
   * without moving money (money moves when the lease/reservation is taken).
   */
  trackTokenSpend(tokenId: string, amount: number, caps: Caps): ReserveResult {
    assertAmount(amount);
    const today = day(this.now());
    if (caps.tokenDaily != null) {
      const spent = this.s.getSpend(`t:${tokenId}`, today);
      if (spent + amount > caps.tokenDaily) return { ok: false, code: "spend_cap_exceeded", cap: "token_daily", remaining: Math.max(0, caps.tokenDaily - spent) };
    }
    if (caps.tokenTotal != null) {
      const spent = this.s.getSpend(`t:${tokenId}`, "total");
      if (spent + amount > caps.tokenTotal) return { ok: false, code: "spend_cap_exceeded", cap: "token_total", remaining: Math.max(0, caps.tokenTotal - spent) };
    }
    this.s.addSpends(`t:${tokenId}`, today, "total", amount, amount);
    return { ok: true, available: this.available };
  }

  /** Roll back previously tracked token spend when the accompanying operation fails. */
  refundTokenSpend(tokenId: string, amount: number): void {
    assertAmount(amount);
    if (amount === 0) return;
    const today = day(this.now());
    const d = Math.min(amount, this.s.getSpend(`t:${tokenId}`, today));
    const t = Math.min(amount, this.s.getSpend(`t:${tokenId}`, "total"));
    if (d || t) this.s.addSpends(`t:${tokenId}`, today, "total", -d, -t);
  }

  /**
   * Grant a credit lease to a hot path (TopicDO). Like a reservation, but settled by the
   * holder returning what it didn't spend. Grants at most `max` and at least `min`.
   */
  lease(min: number, max: number, ref: string, opts: { meta?: string; funded?: number } = {}): { granted: number } | { granted: 0; shortfall: number } {
    assertAmount(min);
    assertAmount(max);
    const { meta, funded = 0 } = opts;
    assertAmount(funded);
    const avail = this.available + funded;
    const granted = Math.min(max, avail);
    // Nothing granted records nothing, so what was drawn for it is still the caller's to return.
    if (avail < min || granted === 0) return { granted: 0, shortfall: Math.max(0, min - avail) };
    this.moveAvailable(funded - granted);
    this.s.setReserved(this.reserved + granted);
    this.s.putReservation({ ref, amount: granted, tokenId: null, time: this.now() });
    this.addSpend(null, granted);
    this.entry("lease", -granted, ref, meta);
    return { granted };
  }

  /** Return a lease: `unused` goes back to available, the rest is recorded as spent. */
  returnLease(ref: string, unused: number, meta?: string): { spent: number } {
    const r = this.s.getReservation(ref);
    if (!r) throw new Error(`unknown lease ${ref}`);
    const back = Math.min(Math.max(0, unused), r.amount);
    this.s.deleteReservation(ref);
    this.s.setReserved(this.reserved - r.amount);
    this.moveAvailable(back);
    if (back) this.addSpend(null, -back);
    this.entry("lease_return", back, ref, meta);
    return { spent: r.amount - back };
  }

  /**
   * Admin/automatic adjustment (refund, chargeback recovery). Negative adjustments are clamped
   * so available never drops below zero; the unrecovered remainder is reported.
   */
  adjust(amount: number, ref: string, reason: string): { applied: number; unrecovered: number } {
    if (!Number.isSafeInteger(amount)) throw new Error("amount must be an integer");
    const key = `adjust:${ref}`;
    if (this.s.hasRef(key)) return { applied: 0, unrecovered: 0 };
    this.s.addRef(key);
    const applied = amount >= 0 ? amount : -Math.min(-amount, this.available);
    this.s.setAvailable(this.available + applied);
    this.entry(amount < 0 && reason.startsWith("refund") ? "refund" : "adjust", applied, ref, reason);
    return { applied, unrecovered: applied - amount };
  }
}

/** In-memory store for tests and simulations. */
export class MemoryLedgerStore implements LedgerStore {
  available = 0;
  reserved = 0;
  reservations = new Map<string, Reservation>();
  refs = new Set<string>();
  entries: Entry[] = [];
  spend = new Map<string, number>();
  getAvailable() { return this.available; }
  setAvailable(v: number) { this.available = v; }
  getReserved() { return this.reserved; }
  setReserved(v: number) { this.reserved = v; }
  getReservation(ref: string) { return this.reservations.get(ref) ?? null; }
  putReservation(r: Reservation) { this.reservations.set(r.ref, r); }
  deleteReservation(ref: string) { this.reservations.delete(ref); }
  hasRef(ref: string) { return this.refs.has(ref); }
  addRef(ref: string) { this.refs.add(ref); }
  appendEntry(e: Omit<Entry, "seq">) { const full = { ...e, seq: this.entries.length + 1 }; this.entries.push(full); return full; }
  getSpend(key: string, period: string) { return this.spend.get(`${key}|${period}`) ?? 0; }
  addSpends(key: string, day: string, period: string, dayDelta: number, periodDelta: number) { this.addSpend(key, day, dayDelta); this.addSpend(key, period, periodDelta); }
  addSpend(key: string, period: string, delta: number) { this.spend.set(`${key}|${period}`, this.getSpend(key, period) + delta); }
}
