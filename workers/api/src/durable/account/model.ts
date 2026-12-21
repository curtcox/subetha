// AccountDO's SQLite ledger store, its limits, and the small types its operations share.
import { type Entry, type LedgerStore, type Reservation, type ReserveResult } from "../../ledger.ts";

export class SqlLedgerStore implements LedgerStore {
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

export const HOLD_DAYS = 7;
export const TELEPHONY_HOLD_CAP_MICROS = 5_000_000;
/** How long an AccountDO trusts its cached payer (the linked DBA account) before asking D1 again. */
export const PAYER_TTL_MS = 60_000;

export interface Balance { available: number; reserved: number }
/** A service credit on its way to tally, kept until tally answers (account/tally.ts drain). */
export type PendingCredit = { account: string | null; amount: number; key: string; spend_only?: true; reason?: string };
/** Money taken from tally for one action, and who paid it (account/tally.ts draw). */
export type Draw = { micros: number; payer?: string };
/** An entry's meta, with what was drawn from tally for it. `sku=` stays first: readers match on it. */
export const drawMeta = (d: Draw, meta?: string): string | undefined =>
  [meta, d.micros > 0 ? `tally=${d.micros} payer=${d.payer}` : undefined].filter(Boolean).join(" ") || undefined;

/** What a charge or hold answers while the account is paused (its kill switch). */
export const PAUSED: ReserveResult = { ok: false, code: "spend_cap_exceeded", cap: "account_paused", remaining: 0 };
