// AccountDO: one per account. Single-threaded, so double-spends are impossible (PLAN §7).
import { DurableObject } from "cloudflare:workers";
import { LOW_BALANCE_MICROS, siteEventPrice, stageSiteEvent } from "../site-event-producer.ts";
import { Ledger, type Caps, type Entry, type ReserveResult } from "../ledger.ts";
import type { Env } from "../types.ts";
import { tallyMeter, type TallyMeter } from "../tally.ts";
import type { MeterStorage } from "../vendor/tally/index.js";
import { ReplayGuard } from "./replay.ts";
import { type Usage } from "../usage.ts";
import { SqlLedgerStore, type Balance, type Draw } from "./account/model.ts";
import * as charges from "./account/charges.ts";
import * as history from "./account/history.ts";
import * as rent from "./account/rent.ts";
import * as tally from "./account/tally.ts";

export class AccountDO extends DurableObject<Env> {
  // Operation modules (durable/account/*.ts) reach the bindings and state through these.
  declare env: Env;
  declare ctx: DurableObjectState<{}>;
  readonly ledger: Ledger;
  readonly store: SqlLedgerStore;
  readonly replays: ReplayGuard;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new SqlLedgerStore(ctx.storage.sql);
    this.ledger = new Ledger(this.store);
    this.replays = new ReplayGuard(ctx.storage);
    void ctx.blockConcurrencyWhile(() => tally.moveToTally(this));
  }

  async preTally(): Promise<number> { return tally.preTally(this); }

  tx<T>(fn: () => T): T {
    const out = this.ctx.storage.transactionSync(fn);
    void this.scheduleJournal();
    return out;
  }

  /** Site events (DBA B11 J7): spendable credit crossing below $1 sends balance.low once per descent. */
  async watchLow(available: number) {
    const sent = (await this.ctx.storage.get<boolean>("low_sent")) ?? false;
    if (available < LOW_BALANCE_MICROS && !sent) {
      await this.ctx.storage.put("low_sent", true);
      this.ctx.waitUntil(this.lowBalance(available));
    } else if (available >= LOW_BALANCE_MICROS && sent) {
      await this.ctx.storage.delete("low_sent");
    }
  }

  async lowBalance(available: number) {
    const accountId = await this.ctx.storage.get<string>("account_id");
    if (!accountId) return;
    await stageSiteEvent(this.env, accountId, { type: "balance.low", id: `${Date.now()}`,
      data: { balance_microdollars: Math.max(0, available - siteEventPrice()), threshold_microdollars: LOW_BALANCE_MICROS } },
    (micros, ref) => charges.charge(this, micros, ref, null, {}, true, "sku=site_event", true));
  }

  // ---------- tally ----------
  meterCache: TallyMeter | null = null;
  get meter(): TallyMeter {
    return (this.meterCache ??= tallyMeter(this.env, this.ctx.storage as unknown as MeterStorage));
  }
  payerCache: { at: number; account: string | null } | null = null;

  moneyTail: Promise<void> = Promise.resolve();

  async payerChanged(before = false): Promise<boolean> { return tally.payerChanged(this, before); }
  /** An account that becomes part of another gives it what only SubEtha holds (account-join.ts). */
  async handOver(ref: string): Promise<tally.HandOver> { return tally.handOver(this, ref); }
  async takeOver(from: tally.HandOver): Promise<void> { return tally.takeOver(this, from); }
  async tokenTotals(ids: string[]): Promise<Record<string, number>> { return Object.fromEntries(ids.map((id) => [id, this.store.getSpend(`t:${id}`, "total")])); }
  async releaseMoney(): Promise<{ settled: boolean; reserved: number }> { return tally.release(this); }

  insufficient(amount: number): ReserveResult {
    return { ok: false, code: "insufficient_balance", shortfall: Math.max(0, amount - this.ledger.available), available: this.ledger.available };
  }

  async scheduleAlarmAt(at: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at);
  }

  async scheduleJournal() {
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

  /** Funds `need` µ¢ from tally; a method so tests can gate it (tally.test.ts). */
  async draw(need: number): Promise<Draw | null> { return tally.draw(this, need); }

  async spendable(fresh = false): Promise<number> {
    const account = await tally.currentPayer(this);
    if (!account) return this.ledger.available;
    let state = await this.meter.state(account);
    if ((fresh || !(state.expires_at > Date.now())) && (await this.meter.refresh(account)).ok) state = await this.meter.state(account);
    return this.ledger.available + state.allowance_microdollars;
  }

  // ---------- account controls (kill switch, daily/monthly caps) ----------
  async setControls(c: { paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null }): Promise<void> { return charges.setControls(this, c); }

  controls: { paused: boolean; dailyCapMicros: number | null; monthlyCapMicros?: number | null } | null = null;

  async charge(amount: number, ref: string, tokenId: string | null, caps: Caps, once = false, meta?: string, bypassControls = false): Promise<ReserveResult> { return charges.charge(this, amount, ref, tokenId, caps, once, meta, bypassControls); }

  async reserve(amount: number, ref: string, tokenId: string | null, caps: Caps, category: "telephony" | null = null, meta?: string): Promise<ReserveResult> { return charges.reserve(this, amount, ref, tokenId, caps, category, meta); }

  async hasCharge(ref: string): Promise<boolean> { return charges.hasCharge(this, ref); }

  async trackTokenSpend(tokenId: string, amount: number, caps: Caps): Promise<ReserveResult> { return charges.trackTokenSpend(this, tokenId, amount, caps); }

  async refundTokenSpend(tokenId: string, amount: number): Promise<void> { return charges.refundTokenSpend(this, tokenId, amount); }

  async settle(ref: string, actual: number) { return charges.settle(this, ref, actual); }

  async release(ref: string) { return charges.release(this, ref); }

  async ensureRentHold(amount: number, holdRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> { return rent.ensureRentHold(this, amount, holdRef, tokenId, caps, meta); }

  async settleRentHold(holdRef: string, actual: number, chargeRef: string, tokenId: string | null, caps: Caps, meta?: string): Promise<ReserveResult> { return rent.settleRentHold(this, holdRef, actual, chargeRef, tokenId, caps, meta); }

  async releaseRentHold(holdRef: string): Promise<number> { return rent.releaseRentHold(this, holdRef); }

  async lease(min: number, max: number, ref: string): Promise<{ granted: number; shortfall?: number; reason?: "paused" | "account_daily" | "account_monthly" | "insufficient_balance" }> { return rent.lease(this, min, max, ref); }

  async returnLease(ref: string, unused: number, meta?: string) { return rent.returnLease(this, ref, unused, meta); }

  async adjust(amount: number, ref: string, reason: string) { return history.adjust(this, amount, ref, reason); }

  async creditSale(amount: number, ref: string, reason: string): Promise<void> { return history.creditSale(this, amount, ref, reason); }

  async entries(afterSeq = 0, limit = 100): Promise<Entry[]> { return history.entries(this, afterSeq, limit); }

  async usage(days: number, nowMs = Date.now()): Promise<Usage> { return history.usage(this, days, nowMs); }

  override async alarm() { return history.alarm(this); }

  /** Single-use claim of a device request signature (replay protection within the skew window). */
  async claimNonce(key: string, ttlMs: number): Promise<boolean> {
    return this.replays.claim(key, ttlMs);
  }

  async setAccountId(id: string) {
    await this.ctx.storage.put("account_id", id);
  }
}

export type AccountRpc = Pick<AccountDO, "summary" | "usage" | "balance" | "preTally" | "payerChanged" | "releaseMoney" | "handOver" | "takeOver" | "tokenTotals" | "charge" | "hasCharge" | "reserve" | "settle" | "release" | "ensureRentHold" | "settleRentHold" | "releaseRentHold" | "lease" | "returnLease" | "adjust" | "creditSale" | "entries" | "setAccountId" | "trackTokenSpend" | "refundTokenSpend" | "setControls" | "claimNonce">;

export function accountStub(env: Env, accountId: string): AccountRpc {
  return env.ACCOUNT.get(env.ACCOUNT.idFromName(accountId)) as unknown as AccountRpc;
}
