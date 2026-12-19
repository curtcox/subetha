// AccountDO: one per account. Single-threaded, so double-spends are impossible (PLAN §7).
import { DurableObject } from "cloudflare:workers";
import { LOW_BALANCE_MICROS, siteEventPrice, stageSiteEvent } from "../site-event-producer.ts";
import { Ledger, type Caps, type Entry, type LedgerStore, type Reservation, type ReserveResult } from "../ledger.ts";
import type { Env } from "../types.ts";
import { payerOf, serviceCredit, tallyMeter, type TallyMeter } from "../tally.ts";
import type { MeterStorage } from "../vendor/tally/index.js";
import { ReplayGuard } from "./replay.ts";
import { aggregateUsage, type RefRow, type Usage } from "../usage.ts";

class SqlLedgerStore implements LedgerStore {
  private readonly sql: SqlStorage;
  constructor(sql: SqlStorage) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (ref TEXT PRIMARY KEY, amount INTEGER NOT NULL, token_id TEXT, time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refs (ref TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, amount INTEGER, ref TEXT, available_after INTEGER, reserved_after INTEGER, time INTEGER, meta TEXT);
      CREATE TABLE IF NOT EXISTS spend (key TEXT, period TEXT, amount INTEGER NOT NULL, PRIMARY KEY (key, period));
      CREATE TABLE IF NOT EXISTS spend_now (key TEXT PRIMARY KEY, day TEXT NOT NULL, day_amount INTEGER NOT NULL, period TEXT NOT NULL, period_amount INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS telephony_refs (ref TEXT PRIMARY KEY, amount INTEGER NOT NULL);
      DROP INDEX IF EXISTS entries_time;`);
  }
  private get(k: string): number {
    const r = this.sql.exec<{ v: number }>("SELECT v FROM kv WHERE k = ?", k).toArray()[0];
    return r?.v ?? 0;
  }
  private set(k: string, v: number) {
    this.sql.exec("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  }
  getAvailable() { return this.get("available"); }
  setAvailable(v: number) { this.set("available", v); }
  getReserved() { return this.get("reserved"); }
  setReserved(v: number) { this.set("reserved", v); }
  getReservation(ref: string): Reservation | null {
    const r = this.sql.exec<{ ref: string; amount: number; token_id: string | null; time: number }>("SELECT * FROM reservations WHERE ref = ?", ref).toArray()[0];
    return r ? { ref: r.ref, amount: r.amount, tokenId: r.token_id, time: r.time } : null;
  }
  putReservation(r: Reservation) {
    this.sql.exec("INSERT INTO reservations (ref, amount, token_id, time) VALUES (?, ?, ?, ?)", r.ref, r.amount, r.tokenId, r.time);
  }
  deleteReservation(ref: string) { this.sql.exec("DELETE FROM reservations WHERE ref = ?", ref); }
  hasRef(ref: string) { return this.sql.exec("SELECT 1 FROM refs WHERE ref = ?", ref).toArray().length > 0; }
  addRef(ref: string) { this.sql.exec("INSERT INTO refs (ref) VALUES (?)", ref); }
  appendEntry(e: Omit<Entry, "seq">): Entry {
    const r = this.sql.exec<{ seq: number }>(
      "INSERT INTO entries (kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING seq",
      e.kind, e.amount, e.ref, e.available_after, e.reserved_after, e.time, e.meta ?? null,
    ).one();
    return { ...e, seq: r.seq };
  }
  /**
   * The first entry at or after `time`. Entries are added in time order and never deleted, so their
   * sequence finds it without an index on time, which would cost a row on every entry. (Ask a little
   * early: a clock can step back.)
   */
  seqAt(time: number): number {
    const at = (seq: number) => this.sql.exec<{ seq: number; time: number }>("SELECT seq, time FROM entries WHERE seq >= ? ORDER BY seq LIMIT 1", seq).toArray()[0];
    let lo = 1, hi = (this.sql.exec<{ m: number | null }>("SELECT MAX(seq) AS m FROM entries").one().m ?? 0) + 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), e = at(mid);
      if (e && e.time < time) lo = e.seq + 1;
      else hi = mid;
    }
    return lo;
  }
  /**
   * What `key` has spent in `period`. The account's and each token's current day and longer period
   * share one `spend_now` row, so a charge writes one row for each, not two. Until 2026-12-16 each
   * was a `spend` row of its own, read here until the key's first charge after that.
   */
  getSpend(key: string, period: string) {
    const now = this.sql.exec<{ day: string; day_amount: number; period: string; period_amount: number }>("SELECT day, day_amount, period, period_amount FROM spend_now WHERE key = ?", key).toArray()[0];
    if (now) return now.day === period ? now.day_amount : now.period === period ? now.period_amount : 0;
    const r = this.sql.exec<{ amount: number }>("SELECT amount FROM spend WHERE key = ? AND period = ?", key, period).toArray()[0];
    return r?.amount ?? 0;
  }
  addSpend(key: string, period: string, delta: number) {
    this.sql.exec("INSERT INTO spend (key, period, amount) VALUES (?, ?, ?) ON CONFLICT(key, period) DO UPDATE SET amount = amount + excluded.amount", key, period, delta);
  }
  addSpends(key: string, day: string, period: string, dayDelta: number, periodDelta: number) {
    this.sql.exec("INSERT INTO spend_now (key, day, day_amount, period, period_amount) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET day = excluded.day, day_amount = excluded.day_amount, period = excluded.period, period_amount = excluded.period_amount",
      key, day, this.getSpend(key, day) + dayDelta, period, this.getSpend(key, period) + periodDelta);
  }
  putTelephonyRef(ref: string, amount: number) {
    this.sql.exec("INSERT OR REPLACE INTO telephony_refs (ref, amount) VALUES (?, ?)", ref, amount);
  }
  takeTelephonyRef(ref: string): number | null {
    const r = this.sql.exec<{ amount: number }>("SELECT amount FROM telephony_refs WHERE ref = ?", ref).toArray()[0];
    if (!r) return null;
    this.sql.exec("DELETE FROM telephony_refs WHERE ref = ?", ref);
    return r.amount;
  }
}

const HOLD_DAYS = 7;
const TELEPHONY_HOLD_CAP_MICROS = 5_000_000;
/** How long an AccountDO trusts its cached payer (the linked DBA account) before asking D1 again. */
const PAYER_TTL_MS = 60_000;

export interface Balance { available: number; reserved: number }
/** A service credit on its way to tally, kept until tally answers (durable/account.ts drain). */
type PendingCredit = { account: string | null; amount: number; key: string; spend_only?: true; reason?: string };
/** Money taken from tally for one action, and who paid it (durable/account.ts draw). */
type Draw = { micros: number; payer?: string };
/** An entry's meta, with what was drawn from tally for it. `sku=` stays first: readers match on it. */
const drawMeta = (d: Draw, meta?: string): string | undefined =>
  [meta, d.micros > 0 ? `tally=${d.micros} payer=${d.payer}` : undefined].filter(Boolean).join(" ") || undefined;

// Money (tally): the local Ledger below keeps subetha's caps, reservations, topic leases and
// history. Its `available` is only a small pool: before an action, `draw` takes what the action
// needs from the payer's subetha allowance in tally (a metered charge), recorded on the action's own entry, and after it `drain`
// gives anything left back (a meter refund of unsettled use, else tally's service credit). So the
// user's money stays in tally, and what subetha spent settles there in batches from the alarm.

export class AccountDO extends DurableObject<Env> {
  private readonly ledger: Ledger;
  private readonly store: SqlLedgerStore;
  private readonly replays: ReplayGuard;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new SqlLedgerStore(ctx.storage.sql);
    this.ledger = new Ledger(this.store);
    this.replays = new ReplayGuard(ctx.storage);
    void ctx.blockConcurrencyWhile(() => this.moveToTally());
  }

  /**
   * Once per account, when it first runs on tally: the balance it held here (spendable plus
   * reserved) is set aside as `pre_tally_micros`, for the operator to carry into tally as an
   * opening entry (tally T16). It leaves the pool, and what was reserved then is absorbed as it
   * comes back, so none of it is credited to tally twice.
   */
  private async moveToTally() {
    if (await this.ctx.storage.get<boolean>("tally_moved")) return;
    const spendable = this.ledger.available, reserved = this.ledger.reserved;
    this.ctx.storage.transactionSync(() => {
      if (spendable > 0) this.ledger.adjust(-spendable, "tally-move", "set aside for a tally opening entry");
    });
    await this.ctx.storage.put({ tally_moved: true, pre_tally_micros: spendable + reserved, pre_tally_outstanding: reserved });
  }

  /** What the account held before money moved to tally (for the operator's opening entry). */
  async preTally(): Promise<number> {
    return (await this.ctx.storage.get<number>("pre_tally_micros")) ?? 0;
  }

  private tx<T>(fn: () => T): T {
    const out = this.ctx.storage.transactionSync(fn);
    void this.scheduleJournal();
    return out;
  }

  /** Site events (DBA B11 J7): spendable credit crossing below $1 sends balance.low once per descent. */
  private async watchLow(available: number) {
    const sent = (await this.ctx.storage.get<boolean>("low_sent")) ?? false;
    if (available < LOW_BALANCE_MICROS && !sent) {
      await this.ctx.storage.put("low_sent", true);
      this.ctx.waitUntil(this.lowBalance(available));
    } else if (available >= LOW_BALANCE_MICROS && sent) {
      await this.ctx.storage.delete("low_sent");
    }
  }

  private async lowBalance(available: number) {
    const accountId = await this.ctx.storage.get<string>("account_id");
    if (!accountId) return;
    await stageSiteEvent(this.env, accountId, { type: "balance.low", id: `${Date.now()}`,
      data: { balance_microdollars: Math.max(0, available - siteEventPrice()), threshold_microdollars: LOW_BALANCE_MICROS } },
    (micros, ref) => this.charge(micros, ref, null, {}, true, "sku=site_event", true));
  }

  // ---------- tally ----------
  private meterCache: TallyMeter | null = null;
  private get meter(): TallyMeter {
    return (this.meterCache ??= tallyMeter(this.env, this.ctx.storage as unknown as MeterStorage));
  }
  private payerCache: { at: number; account: string | null } | null = null;

  private moneyTail: Promise<void> = Promise.resolve();
  /** A tally round trip yields to other RPCs. Keep funding, local spending and refunds together. */
  private money<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.moneyTail.then(fn);
    this.moneyTail = run.then(() => {}, () => {});
    return run;
  }

  /** The tally account paying for this one (its linked DBA account), or null. */
  private async payer(): Promise<string | null> {
    if (this.payerCache && Date.now() - this.payerCache.at < PAYER_TTL_MS) return this.payerCache.account;
    const id = await this.ctx.storage.get<string>("account_id");
    const account = id ? await payerOf(this.env, id) : null;
    this.payerCache = { at: Date.now(), account };
    return account;
  }

  /**
   * The account is about to link or unlink devicebasedauth.org (`before`), or just did. Before,
   * what the pool holds goes back to the paying identity; after, the cached payer is forgotten.
   */
  async payerChanged(before = false): Promise<void> {
    return this.money(async () => {
      if (before) await this.drain();
      this.payerCache = null;
      if (!before) await this.sendCredits(); // Sale credit that waited for someone to pay.
    });
  }

  /**
   * Takes from tally what the pool lacks of `need` µ$. Null when tally refuses or no one pays. The
   * caller records it on the action's own ledger entry, or gives it back with `undraw`.
   */
  private async draw(need: number): Promise<Draw | null> {
    const short = need - this.ledger.available;
    if (short <= 0) return { micros: 0 };
    const payer = await this.payer();
    if (!payer) return null;
    const r = await this.meter.authorize(payer, short);
    if (!r.ok) return null;
    if (this.store.getSpend("first_topup_at", "ms") === 0) this.store.addSpend("first_topup_at", "ms", Date.now());
    if (r.flush_at != null) await this.scheduleAlarmAt(r.flush_at);
    return { micros: short, payer };
  }

  /** Records the action `d` was drawn for; an unexpected error gives the money back first. */
  private async record<T>(d: Draw, fn: () => T): Promise<T> {
    try { return this.tx(fn); } catch (e) { await this.undraw(d); throw e; }
  }

  /** The action `d` was drawn for didn't happen: into the pool, and from there back to tally. */
  private async undraw(d: Draw): Promise<void> {
    this.toPool(d);
    await this.drain();
  }

  private toPool(d: Draw) {
    if (d.micros > 0) this.ctx.storage.transactionSync(() => this.ledger.topup(d.micros, `tally:${crypto.randomUUID()}`, `tally payer=${d.payer}`));
  }

  /** Brings the local pool up to `need` µ$ from tally. False when tally refuses or no one pays. */
  private async fund(need: number): Promise<boolean> {
    const d = await this.draw(need);
    if (d) this.toPool(d);
    return d !== null;
  }

  /**
   * Gives what is left in the pool back to tally: unsettled use first (a local meter refund), the
   * rest by service credit into the payer's subetha allowance. What tally refuses comes back to
   * the pool, still spendable here, and the alarm tries again.
   */
  private async drain(): Promise<void> {
    // Reservations and topic leases from before the move come back here; they are in the opening.
    const outstanding = (await this.ctx.storage.get<number>("pre_tally_outstanding")) ?? 0;
    if (outstanding > 0 && this.ledger.available > 0) {
      const take = Math.min(outstanding, this.ledger.available);
      this.ctx.storage.transactionSync(() => this.ledger.adjust(-take, `tally-move:${crypto.randomUUID()}`, "pre-tally reservation returned; in the opening entry"));
      await this.ctx.storage.put("pre_tally_outstanding", outstanding - take);
    }
    const extra = this.ledger.available;
    const account = extra > 0 ? await this.payer() : null;
    if (!account) return this.sendCredits();
    const r = await this.meter.refund(account, extra);
    if (r.refunded_microdollars > 0) this.ctx.storage.transactionSync(() => this.ledger.adjust(-r.refunded_microdollars, `tally-return:${crypto.randomUUID()}`, "returned to tally"));
    const rest = r.remainder_microdollars;
    if (rest > 0) {
      // Out of the pool, and recorded with its key, before the network call: nothing here spends
      // it, and a retry reuses the key, so tally credits it once.
      const ref = crypto.randomUUID();
      const id = (await this.ctx.storage.get<string>("account_id")) ?? "unknown";
      const pending: PendingCredit = { account, amount: rest, key: `subetha-return-${id}-${ref}` };
      this.ctx.storage.transactionSync(() => this.ledger.adjust(-rest, `tally-credit:${ref}`, "returned to tally by service credit"));
      await this.ctx.storage.put(`credit_pending:${ref}`, pending);
    }
    await this.sendCredits();
  }

  /**
   * Sends the service credits waiting in storage. Applied: done. Refused (tally answered and posted
   * nothing): back into the pool, spendable here, for a later drain. No answer: kept with its key
   * for the alarm to send again. Spend-only credit never enters the pool, since what leaves the pool
   * is ordinary credit: refused, it waits too (the buyer's charge may not have settled in tally yet).
   */
  private async sendCredits(): Promise<void> {
    const pending = await this.ctx.storage.list<PendingCredit>({ prefix: "credit_pending:" });
    let refreshed = false, retry = false;
    for (const [k, c] of pending) {
      const account = c.account ?? (await this.payer());
      if (!account) continue;
      const r = await serviceCredit(this.env, account, c.amount, c.key, c.reason ?? "subetha: credit returned to the allowance", c.spend_only);
      if (r === "refused" && c.spend_only) { retry = true; continue; }
      if (r === "unknown") { retry = true; continue; }
      if (r === "refused") this.ctx.storage.transactionSync(() => this.ledger.adjust(c.amount, `tally-credit-refused:${k.slice("credit_pending:".length)}`, "service credit refused; kept here"));
      await this.ctx.storage.delete(k);
      // The allowance grew in tally; the meter's copy of it is stale until it asks again.
      if (r === "ok" && !refreshed) { refreshed = true; await this.meter.refresh(account).catch(() => {}); }
      if (r === "refused") retry = true;
    }
    if (retry) await this.scheduleAlarmAt(Date.now() + 60_000);
  }

  private insufficient(amount: number): ReserveResult {
    return { ok: false, code: "insufficient_balance", shortfall: Math.max(0, amount - this.ledger.available), available: this.ledger.available };
  }

  private async scheduleAlarmAt(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }

  private async scheduleJournal() {
    await this.scheduleAlarmAt(Date.now() + 5_000);
  }

  /** O(1) balance and UTC spend counters; summaries never scan topics or history. */
  async summary(credentials: string[] = []) {
    const iso = new Date().toISOString();
    if (credentials.length > 32 || !credentials.every(id => /^crd_[A-Za-z0-9_-]{1,100}$/.test(id))) throw new Error("invalid credential filter");
    return { month: iso.slice(0, 7), credentials: Object.fromEntries(credentials.map(cid => [cid, this.store.getSpend(`t:dba:${cid}:${iso.slice(0, 7)}`, "total")])), available: await this.spendable(), reserved: this.ledger.reserved,
      spentToday: this.store.getSpend("a", iso.slice(0, 10)), spentMonth: this.store.getSpend("a", iso.slice(0, 7)) };
  }

  /**
   * What the account may spend here: the payer's subetha allowance in tally (less what is used here
   * and not settled yet) plus anything in the local pool. The console asks tally every time (money
   * added there tells subetha nothing); other callers only when there is no live lease.
   */
  async balance(): Promise<Balance> {
    return { available: await this.spendable(true), reserved: this.ledger.reserved };
  }

  private async spendable(fresh = false): Promise<number> {
    const account = await this.payer();
    if (!account) return this.ledger.available;
    let state = await this.meter.state(account);
    if ((fresh || !(state.expires_at > Date.now())) && (await this.meter.refresh(account)).ok) state = await this.meter.state(account);
    return this.ledger.available + state.allowance_microdollars;
  }

  // ---------- account controls (kill switch, daily/monthly caps) ----------
  async setControls(c: { paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null }): Promise<void> {
    const normalized = { paused: c.paused, dailyCapMicros: c.dailyCapMicros, monthlyCapMicros: c.monthlyCapMicros ?? null };
    await this.ctx.storage.put("controls", normalized);
    this.controls = normalized;
  }

  private controls: { paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null } | null = null;
  private async getControls() {
    this.controls ??= (await this.ctx.storage.get<{ paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null }>("controls")) ?? { paused: false, dailyCapMicros: null, monthlyCapMicros: null };
    return this.controls;
  }
  private async withControls(caps: Caps): Promise<Caps | null> {
    const c = await this.getControls();
    if (c.paused) return null;
    return { ...caps, accountDaily: c.dailyCapMicros ?? caps.accountDaily, accountMonthly: c.monthlyCapMicros ?? caps.accountMonthly };
  }
  private static PAUSED: ReserveResult = { ok: false, code: "spend_cap_exceeded", cap: "account_paused", remaining: 0 };

  async charge(amount: number, ref: string, tokenId: string | null, caps: Caps, once = false, meta?: string, bypassControls = false): Promise<ReserveResult> {
    return this.money(() => this.chargeUnlocked(amount, ref, tokenId, caps, once, meta, bypassControls));
  }

  private async chargeUnlocked(amount: number, ref: string, tokenId: string | null, caps: Caps, once = false, meta?: string, bypassControls = false): Promise<ReserveResult> {
    const c = bypassControls ? caps : await this.withControls(caps);
    if (!c) return AccountDO.PAUSED;
    if (once && this.store.hasRef(`charge:${ref}`)) return { ok: true, available: this.ledger.available, duplicate: true };
    const d = await this.draw(amount);
    if (!d) return this.insufficient(amount);
    const r = await this.record(d, () => this.ledger.charge(amount, ref, { tokenId, caps: c, once, meta: drawMeta(d, meta), funded: d.micros }));
    if (!r.ok) await this.undraw(d);
    if (!r.ok) return r;
    const available = await this.spendable();
    await this.watchLow(available);
    return { ...r, available };
  }

  /**
   * Reserve before acting. Category "telephony" (SMS/voice) is subject to the new-funds hold:
   * until the first top-up is HOLD_DAYS old, total telephony spend is capped (PLAN §8).
   */
  async reserve(amount: number, ref: string, tokenId: string | null, caps: Caps, category: "telephony" | null = null, meta?: string): Promise<ReserveResult> {
    return this.money(async () => {
      const withCtl = await this.withControls(caps);
      if (!withCtl) return AccountDO.PAUSED;
      caps = withCtl;
      const d = await this.draw(amount);
      if (!d) return this.insufficient(amount);
      const r = await this.record(d, () => {
        if (category === "telephony") {
          const first = this.store.getSpend("first_topup_at", "ms");
          const young = first === 0 || Date.now() - first < HOLD_DAYS * 86_400_000;
          const spent = this.store.getSpend("telephony", "total");
          if (young && spent + amount > TELEPHONY_HOLD_CAP_MICROS) {
            return { ok: false, code: "spend_cap_exceeded", cap: "account_daily", remaining: Math.max(0, TELEPHONY_HOLD_CAP_MICROS - spent) } as ReserveResult;
          }
        }
        const r = this.ledger.reserve(amount, ref, { tokenId, caps, meta: drawMeta(d, meta), funded: d.micros });
        if (r.ok && category === "telephony") {
          this.store.putTelephonyRef(ref, amount);
          this.store.addSpend("telephony", "total", amount);
        }
        return r;
      });
      if (!r.ok) await this.undraw(d);
      if (!r.ok) return r;
      const available = await this.spendable();
      await this.watchLow(available);
      return { ...r, available };
    });
  }

  /** Did the once-only charge `ref` go through? (A purchase interrupted between paying and delivering.) */
  async hasCharge(ref: string): Promise<boolean> {
    return this.store.hasRef(`charge:${ref}`);
  }

  async trackTokenSpend(tokenId: string, amount: number, caps: Caps): Promise<ReserveResult> {
    return this.tx(() => this.ledger.trackTokenSpend(tokenId, amount, caps));
  }

  async refundTokenSpend(tokenId: string, amount: number): Promise<void> {
    this.tx(() => this.ledger.refundTokenSpend(tokenId, amount));
  }

  async settle(ref: string, actual: number) {
    return this.money(async () => {
      const out = this.tx(() => {
        const res = this.ledger.settle(ref, actual);
        const tel = this.store.takeTelephonyRef(ref);
        if (tel !== null && res.released > 0) {
          const back = Math.min(res.released, this.store.getSpend("telephony", "total"));
          if (back > 0) this.store.addSpend("telephony", "total", -back);
        }
        return res;
      });
      if (out.released > 0) await this.drain();
      return out;
    });
  }

  async release(ref: string) {
    return this.money(async () => {
      const out = this.tx(() => {
        const released = this.ledger.release(ref);
        const tel = this.store.takeTelephonyRef(ref);
        if (tel !== null && released > 0) {
          const back = Math.min(released, this.store.getSpend("telephony", "total"));
          if (back > 0) this.store.addSpend("telephony", "total", -back);
        }
        return released;
      });
      if (out > 0) await this.drain();
      return out;
    });
  }

  /**
   * Reserves (or tops up) an advance rent hold for the current billing period (PRINCIPLES.md §4.1.3).
   * Bypasses account pause/caps like rent charges so funded paused accounts are never frozen.
   */
  async ensureRentHold(amount: number, holdRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
    return this.money(() => this.ensureRentHoldUnlocked(amount, holdRef, tokenId, caps, meta));
  }

  private async ensureRentHoldUnlocked(amount: number, holdRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
    if (amount <= 0) return { ok: true, available: await this.spendable() };
    const cur = this.store.getReservation(holdRef);
    const delta = Math.max(0, amount - (cur?.amount ?? 0));
    if (delta === 0) return { ok: true, available: await this.spendable(), duplicate: true };
    if (!(await this.fund(delta))) return this.insufficient(delta);
    const r = this.tx(() => this.ledger.ensureReservation(amount, holdRef, { tokenId, caps, meta }));
    if (!r.ok) {
      await this.drain();
      return r;
    }
    const available = await this.spendable();
    await this.watchLow(available);
    return { ...r, available };
  }

  /**
   * Settles a period's rent out of its advance hold (releasing any unused remainder back to
   * available), or charges directly when no prior hold exists. Idempotent by `chargeRef`.
   */
  async settleRentHold(holdRef: string, actual: number, chargeRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> {
    return this.money(async () => {
      if (this.store.hasRef(`charge:${chargeRef}`)) return { ok: true, available: await this.spendable(), duplicate: true };
      const cur = this.store.getReservation(holdRef);
      if (!cur) return actual ? this.chargeUnlocked(actual, chargeRef, tokenId, caps, true, meta, true) : { ok: true, available: await this.spendable() };
      if (actual > cur.amount) {
        const topped = await this.ensureRentHoldUnlocked(actual, holdRef, tokenId, caps, meta);
        if (!topped.ok) return topped;
      }
      const out = this.tx(() => {
        const res = this.ledger.settle(holdRef, actual);
        this.store.addRef(`charge:${chargeRef}`);
        return res;
      });
      if (out.released > 0) await this.drain();
      const available = await this.spendable();
      await this.watchLow(available);
      return { ok: true, available };
    });
  }

  async releaseRentHold(holdRef: string): Promise<number> {
    return this.release(holdRef);
  }

  async lease(min: number, max: number, ref: string): Promise<{ granted: number; shortfall?: number; reason?: "paused" | "account_daily" | "account_monthly" | "insufficient_balance" }> {
    return this.money(async () => {
      const c = await this.getControls();
      if (c.paused) return { granted: 0, shortfall: min, reason: "paused" };
      const nowIso = new Date().toISOString();
      if (c.dailyCapMicros != null) {
        const left = c.dailyCapMicros - this.store.getSpend("a", nowIso.slice(0, 10));
        if (left < min) return { granted: 0, shortfall: min - Math.max(0, left), reason: "account_daily" };
        max = Math.min(max, left);
      }
      if (c.monthlyCapMicros != null) {
        const left = c.monthlyCapMicros - this.store.getSpend("a", nowIso.slice(0, 7));
        if (left < min) return { granted: 0, shortfall: min - Math.max(0, left), reason: "account_monthly" };
        max = Math.min(max, left);
      }
      // As much of `max` as tally covers, and at least `min`.
      const d = (await this.draw(max)) ?? (await this.draw(min));
      if (!d) return { granted: 0, shortfall: Math.max(0, min - this.ledger.available), reason: "insufficient_balance" };
      const r = await this.record(d, () => this.ledger.lease(min, max, ref, { meta: drawMeta(d), funded: d.micros }));
      if (r.granted === 0) {
        await this.undraw(d);
        return { ...r, reason: "insufficient_balance" };
      }
      // Publishes paid from leases must still raise balance.low, as a direct charge does.
      await this.watchLow(await this.spendable());
      return r;
    });
  }

  async returnLease(ref: string, unused: number, meta?: string) {
    return this.money(async () => {
      const out = this.tx(() => this.ledger.returnLease(ref, unused, meta));
      await this.drain();
      return out;
    });
  }

  /**
   * A correction outside an action. A positive amount gives money back (an unclaimed invite, a
   * joiner's invite credit): it goes to the payer in tally. A negative one takes money, at most
   * what the account has.
   */
  async adjust(amount: number, ref: string, reason: string) {
    return this.money(async () => {
      if (amount < 0) await this.fund(Math.min(-amount, await this.spendable()));
      const out = this.tx(() => this.ledger.adjust(amount, ref, reason));
      if (amount > 0) await this.drain();
      return out;
    });
  }

  /**
   * Pays this account for something it sold: credit it can spend here but never take out of tally
   * (tally T30; terms §2.1). It goes straight to the allowance under the sale's own key instead of
   * through the pool. Repeating a `ref` credits nothing more.
   */
  async creditSale(amount: number, ref: string, reason: string): Promise<void> {
    return this.money(async () => {
      const account = await this.payer();
      const applied = this.tx(() => {
        const out = this.ledger.adjust(amount, ref, reason);
        if (out.applied > 0) this.ledger.adjust(-amount, `tally-credit:${ref}`, "paid into the tally allowance as spend-only credit");
        return out.applied;
      });
      if (applied > 0) await this.ctx.storage.put(`credit_pending:${ref}`, { account, amount, key: `subetha-${ref}`, spend_only: true, reason } satisfies PendingCredit);
      await this.sendCredits();
    });
  }

  async entries(afterSeq = 0, limit = 100): Promise<Entry[]> {
    return this.ctx.storage.sql
      .exec("SELECT * FROM entries WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, Math.min(limit, 1000))
      .toArray()
      .map((e) => ({ ...(e as unknown as Entry), meta: (e.meta as string | null) ?? undefined }));
  }

  /** Spend by category and day for the last `days` UTC days (usage.ts). */
  async usage(days: number, nowMs = Date.now()): Promise<Usage> {
    // A week of margin before the window, so refs that started inside it keep their opening entry
    // even if they closed later; refs that started before it are dropped by aggregateUsage.
    const from = nowMs - (days + 7) * 86_400_000;
    const rows = this.ctx.storage.sql.exec<RefRow>(
      `SELECT ref, MIN(time) AS start, SUM(amount) AS net,
              SUM(CASE WHEN kind IN ('charge', 'settle', 'lease_return') THEN 1 ELSE 0 END) AS closed,
              MAX(CASE WHEN kind IN ('charge', 'reserve', 'lease_return') THEN meta END) AS meta
         FROM entries WHERE seq >= ? AND time >= ? AND kind IN ('charge', 'reserve', 'settle', 'lease', 'lease_return')
        GROUP BY ref`, this.store.seqAt(from - 60_000), from).toArray();
    return aggregateUsage(rows, nowMs, days);
  }

  /** Journals new ledger entries to D1 (nightly reconciliation compares this to Stripe). */
  override async alarm() {
    await this.money(async () => {
      this.sweepStaleReservations(Date.now());
      // Settle what this account spent here with tally once a batch is due, and give back what an
      // earlier service credit could not.
      try {
        await this.drain();
        const { next_at } = await this.meter.flush();
        if (next_at != null) await this.scheduleAlarmAt(Math.max(next_at, Date.now() + 1_000));
      } catch (e) {
        console.error("tally settlement retry", e);
        await this.scheduleAlarmAt(Date.now() + 60_000);
      }
    });
    const accountId = (await this.ctx.storage.get<string>("account_id")) ?? this.ctx.id.toString();
    const journaled = (await this.ctx.storage.get<number>("journaled_seq")) ?? 0;
    const batch = await this.entries(journaled, 500);
    if (batch.length === 0) return;
    let failed = false;
    try {
      await this.env.DB.batch(batch.map((e) =>
        this.env.DB.prepare("INSERT OR IGNORE INTO ledger_journal (account_id, seq, kind, amount, ref, available_after, reserved_after, time, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(accountId, e.seq, e.kind, e.amount, e.ref, e.available_after, e.reserved_after, e.time, e.meta ?? null)));
      await this.ctx.storage.put("journaled_seq", batch[batch.length - 1]!.seq);
    } catch (err) {
      failed = true;
      console.error("journal failed", err);
    }
    if (failed) await this.scheduleAlarmAt(Date.now() + 15_000);
    else if (batch.length === 500) await this.scheduleAlarmAt(Date.now() + 1_000);
  }

  /** Delivery, guarded-voice, and test reservations older than a day are settled in full (the action may have happened). */
  private sweepStaleReservations(now: number) {
    const stale = this.ctx.storage.sql.exec<{ ref: string; amount: number }>(
      "SELECT ref, amount FROM reservations WHERE time < ? AND (ref LIKE 'dlv:%' OR ref LIKE 'test:%' OR ref LIKE 'gv:%')",
      now - 86_400_000,
    ).toArray();
    for (const r of stale) {
      this.tx(() => {
        this.ledger.settle(r.ref, r.amount);
        this.store.takeTelephonyRef(r.ref);
      });
    }
    if (this.ctx.storage.sql.exec("SELECT 1 FROM reservations LIMIT 1").toArray().length) void this.scheduleAlarmAt(now + 3_600_000);
  }

  /** Single-use claim of a device request signature (replay protection within the skew window). */
  async claimNonce(key: string, ttlMs: number): Promise<boolean> {
    return this.replays.claim(key, ttlMs);
  }

  async setAccountId(id: string) {
    await this.ctx.storage.put("account_id", id);
  }
}

export type AccountRpc = Pick<AccountDO, "summary" | "usage" | "balance" | "preTally" | "payerChanged" | "charge" | "hasCharge" | "reserve" | "settle" | "release" | "ensureRentHold" | "settleRentHold" | "releaseRentHold" | "lease" | "returnLease" | "adjust" | "creditSale" | "entries" | "setAccountId" | "trackTokenSpend" | "refundTokenSpend" | "setControls" | "claimNonce">;

export function accountStub(env: Env, accountId: string): AccountRpc {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(accountId)) as unknown as AccountRpc;
}
