// TopicDO operations for problem reports (REPORTS_PLAN.md): sealed objects anyone may send and only
// the owner, or a reader the owner allows, may read. They are kept beside the topic's messages and
// never delivered, forwarded, searched or traced.
import { actionPriceMicros, rentNanos } from "@subetha/pricing";
import { sealingKeyId } from "@subetha/sdk/protocol";
import { PRICES } from "../../price-table.ts";
import { hmacSha256Hex, randomBase32, sha256Hex } from "../../crypto.ts";
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import { ledgerRef } from "../../ledger-refs.ts";
import { reportSettings } from "../../report-policy.ts";
import type { Caller, TopicMeta } from "../../types.ts";
import { accountStub } from "../account.ts";
import type { TopicDO } from "../topic.ts";
import { idMatch, today } from "./model.ts";
import * as config from "./config.ts";
import * as money from "./money.ts";
import { hasTables, type TopicProfile } from "./profile.ts";
import * as subscribe from "./subscribe.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS reports (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, time INTEGER NOT NULL, expires INTEGER NOT NULL, kid TEXT NOT NULL, handled INTEGER NOT NULL DEFAULT 0, hash TEXT NOT NULL, sealed TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS reports_expires ON reports (expires);
      CREATE TABLE IF NOT EXISTS report_sent (who TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (who, id)) WITHOUT ROWID;`;

const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The most one topic stores, so that a flood can't fill the topic's storage. */
const MAX_STORED = 20_000;

export interface ReportInput {
  id: string;
  /** What the sending device calls itself to this topic. */
  device: string;
  kid: string;
  sealed: string;
  /** The sender's network (report-routes.ts addressBlock). */
  address: string;
  caller: Caller;
  /** The sender asked to pay past the free number, with a credential that may publish here. */
  pay: boolean;
}
export interface ReportRow { id: string; time: number; expires: number; size: number; kid: string; handled: boolean; sealed?: string }
type StoredRow = Omit<ReportRow, "handled"> & { seq: number; handled: number };

const limited = (message: string, retryMs: number) => rpcError("rate_limited", message, { retry_after_s: Math.max(1, Math.ceil(retryMs / 1000)) });

/** How long until `who` is below `limit` reports in `windowMs`; 0 when they already are. */
function waitFor(tdo: TopicDO, who: string, windowMs: number, limit: number, now: number): number {
  const oldest = tdo.sql.exec<{ at: number }>("SELECT at FROM report_sent WHERE who = ? AND at > ? ORDER BY at DESC LIMIT 1 OFFSET ?", who, now - windowMs, limit - 1).toArray()[0];
  return oldest ? oldest.at + windowMs - now : 0;
}

const stored = (tdo: TopicDO) => tdo.kv.get<number>("reports_stored") ?? 0;

/** What reports have cost the owner today. */
function spentToday(tdo: TopicDO): number {
  const s = tdo.kv.get<{ day: string; micros: number }>("report_spend");
  return s?.day === today() ? s.micros : 0;
}

/** Counts an owner-paid report against the reports' own cap and the topic's, before anything is awaited. */
function claimOwnerSpend(tdo: TopicDO, meta: TopicMeta, micros: number, cap: number, now: number): void {
  const spent = spentToday(tdo), topic = money.topicSpend(tdo);
  if (spent + micros > cap || topic.today + micros > (meta.policy.daily_cap_micros ?? Infinity)) throw limited("this app can't take more reports today", DAY - (now % DAY));
  if (topic.thisMonth + micros > (meta.policy.monthly_cap_micros ?? Infinity)) throw rpcError("spend_cap_exceeded", "topic monthly cap reached", { cap: "topic_monthly" });
  addOwnerSpend(tdo, micros);
}

function addOwnerSpend(tdo: TopicDO, micros: number): void {
  tdo.kv.put("report_spend", { day: today(), micros: Math.max(0, spentToday(tdo) + micros) });
  money.addTopicSpend(tdo, micros);
}

/** One charge for the report, however often it is retried. */
async function pay(tdo: TopicDO, meta: TopicMeta, payer: Caller | null, micros: number, id: string): Promise<void> {
  const r = await accountStub(tdo.env, payer?.accountId ?? meta.owner).charge(micros, ledgerRef("report", meta.name, id), payer?.tokenId ?? null, { tokenDaily: payer?.caps.daily ?? null, tokenTotal: payer?.caps.total ?? null }, true);
  if (r.ok) return;
  if (r.code === "insufficient_balance") throw rpcError(payer ? "insufficient_balance" : "no_funded_owner", payer ? undefined : "this app's owner can't take reports now", { payer: payer ? "sender" : "topic_owner", required_microdollars: micros });
  if (r.cap === "account_paused") throw rpcError("topic_paused", "account is paused");
  throw rpcError("spend_cap_exceeded", "spend cap reached", payer ? { cap: r.cap } : {});
}

export async function sendReport(tdo: TopicDO, input: ReportInput): Promise<RpcResult<{ id: string; expires: number }>> {
  return asResult(async () => {
    const meta = tdo.meta;
    if (!meta?.policy.reports) throw rpcError("not_found", "this topic takes no reports");
    if (tdo.accountPaused || meta.policy.paused) throw rpcError("topic_paused");
    const s = reportSettings(meta.policy.reports);
    if (!(await Promise.all(s.keys.map(sealingKeyId))).includes(input.kid)) throw rpcError("bad_request", "the report is sealed to a key this topic doesn't use");
    if (!tdo.kv.get<string>("report_salt")) tdo.kv.put("report_salt", randomBase32(32));
    const salt = tdo.kv.get<string>("report_salt")!;
    const [hash, device, address] = await Promise.all([sha256Hex(`${input.kid}\n${input.sealed}`), hmacSha256Hex(salt, `device ${input.device}`), hmacSha256Hex(salt, `address ${input.address}`)]);
    const old = tdo.sql.exec<{ hash: string; expires: number }>("SELECT hash, expires FROM reports WHERE id = ?", input.id).toArray()[0];
    if (old) {
      if (old.hash !== hash) throw rpcError("conflict", "that report number is taken; send the report under a new one");
      return { id: input.id, expires: old.expires };
    }

    // From here to the charge nothing is awaited, so reports sent together can't share a place.
    const now = Date.now(), who = input.caller.accountId ? `account:${input.caller.accountId}` : `device:${device}`, from = `address:${address}`;
    if (stored(tdo) >= MAX_STORED) throw limited("this app can't take more reports today", DAY - (now % DAY));
    const wait = Math.max(waitFor(tdo, who, HOUR, s.per_hour, now), waitFor(tdo, who, DAY, s.per_day, now));
    const payer = wait && input.pay && input.caller.accountId ? input.caller : null;
    const price = priceOf(s.retention_days, payer ? null : config.tier(tdo));
    if (wait && !payer) throw limited(`you can send ${s.per_hour} reports an hour and ${s.per_day} a day`, wait);
    const busy = payer ? 0 : waitFor(tdo, from, DAY, s.address_per_day, now);
    if (busy) throw limited("too many reports from this network today", busy);
    if (!payer) claimOwnerSpend(tdo, meta, price, s.daily_cap_micros, now);
    for (const w of payer ? [who] : [who, from]) tdo.sql.exec("INSERT OR IGNORE INTO report_sent (who, id, at) VALUES (?, ?, ?)", w, input.id, now);
    try {
      await pay(tdo, meta, payer, price, input.id);
    } catch (e) {
      tdo.sql.exec("DELETE FROM report_sent WHERE id = ?", input.id);
      if (!payer) addOwnerSpend(tdo, -price);
      throw e;
    }
    const expires = Math.floor((now + s.retention_days * DAY) / 1000);
    const added = tdo.sql.exec("INSERT OR IGNORE INTO reports (id, time, expires, kid, hash, sealed) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq", input.id, Math.floor(now / 1000), expires, input.kid, hash, input.sealed).toArray();
    if (added.length) tdo.kv.put("reports_stored", stored(tdo) + 1);
    const at = await tdo.ctx.storage.getAlarm();
    if (at === null || at > now + DAY) await tdo.ctx.storage.setAlarm(now + DAY + 1000);
    return { id: input.id, expires };
  });
}

/** Sending and keeping one report. A sender who pays does so at the standard price. */
function priceOf(days: number, tier: string | null): number {
  return actionPriceMicros(PRICES, "report", tier ?? undefined) + Math.ceil(rentNanos(PRICES, "report_day", days, tier ?? undefined) / 1000);
}

/** Reports are for the owner and the readers they name, whatever else opens the topic. */
async function checkReader(tdo: TopicDO, caller: Caller): Promise<TopicMeta> {
  subscribe.checkRead(tdo, caller, "poll");
  const meta = tdo.meta!;
  if (caller.accountId !== meta.owner && !idMatch(meta.policy.allowed_readers, caller)) throw rpcError("forbidden", "not allowed to read this topic's reports");
  await money.payRead(tdo, caller, actionPriceMicros(PRICES, "api_request", config.tier(tdo)));
  return meta;
}

const unknownReport = () => rpcError("not_found", "no such report (unknown, deleted or expired)");
/** A topic that never took reports has none. */
function requireTables(tdo: TopicDO): void {
  if (!hasTables(tdo, reportsProfile)) throw unknownReport();
}

const COLUMNS = "seq, id, time, expires, length(sealed) AS size, kid, handled";
const view = ({ seq: _seq, handled, ...r }: StoredRow): ReportRow => ({ ...r, handled: !!handled });
const nowSec = () => Math.floor(Date.now() / 1000);

/** Newest first; `next` is what to pass as `before` for the ones after these. */
export async function listReports(tdo: TopicDO, caller: Caller, before: number | null, limit: number): Promise<RpcResult<{ reports: ReportRow[]; next: number | null }>> {
  return asResult(async () => {
    await checkReader(tdo, caller);
    if (!hasTables(tdo, reportsProfile)) return { reports: [], next: null };
    const rows = tdo.sql.exec<StoredRow>(`SELECT ${COLUMNS} FROM reports WHERE seq < ? AND expires >= ? ORDER BY seq DESC LIMIT ?`, before ?? Number.MAX_SAFE_INTEGER, nowSec(), limit + 1).toArray();
    const page = rows.slice(0, limit);
    return { reports: page.map(view), next: rows.length > limit ? page.at(-1)!.seq : null };
  });
}

export async function getReport(tdo: TopicDO, caller: Caller, id: string): Promise<RpcResult<ReportRow>> {
  return asResult(async () => {
    await checkReader(tdo, caller);
    requireTables(tdo);
    const row = tdo.sql.exec<StoredRow>(`SELECT ${COLUMNS}, sealed FROM reports WHERE id = ? AND expires >= ?`, id, nowSec()).toArray()[0];
    if (!row) throw unknownReport();
    return view(row);
  });
}

export async function markReport(tdo: TopicDO, caller: Caller, id: string, handled: boolean): Promise<RpcResult<{ id: string; handled: boolean }>> {
  return asResult(async () => {
    await checkReader(tdo, caller);
    requireTables(tdo);
    if (!tdo.sql.exec("UPDATE reports SET handled = ? WHERE id = ? RETURNING id", handled ? 1 : 0, id).toArray().length) throw unknownReport();
    return { id, handled };
  });
}

export async function deleteReport(tdo: TopicDO, caller: Caller, id: string): Promise<RpcResult<{ deleted: true }>> {
  return asResult(async () => {
    if (caller.accountId !== tdo.meta?.owner) throw rpcError("not_found", "no such topic");
    await checkReader(tdo, caller);
    requireTables(tdo);
    if (!drop(tdo, "id = ?", id)) throw unknownReport();
    return { deleted: true as const };
  });
}

function drop(tdo: TopicDO, where: "id = ?" | "expires < ?", value: string | number): number {
  const gone = tdo.sql.exec(`DELETE FROM reports WHERE ${where} RETURNING seq`, value).toArray().length;
  if (gone) tdo.kv.put("reports_stored", Math.max(0, stored(tdo) - gone));
  return gone;
}

/** Reports lie beside the topic's messages, so they don't manage it. Ones already sent outlast the setting. */
export const reportsProfile: TopicProfile = {
  field: "reports",
  schema: SCHEMA,
  table: "reports",
  async housekeep(tdo, nowMs) {
    drop(tdo, "expires < ?", Math.floor(nowMs / 1000));
    tdo.sql.exec("DELETE FROM report_sent WHERE at < ?", nowMs - DAY);
  },
  nextDue(tdo) {
    const { t } = tdo.sql.exec<{ t: number | null }>(`SELECT MIN(t) AS t FROM (SELECT MIN(expires) * 1000 AS t FROM reports UNION ALL SELECT MIN(at) + ${DAY} FROM report_sent)`).one();
    return t === null ? null : t + 1000;
  },
};

/** The newest reports for the owner's free account export, still sealed. */
export async function exportReports(tdo: TopicDO, ownerAccountId: string, limit: number): Promise<ReportRow[]> {
  if (tdo.meta?.owner !== ownerAccountId || !hasTables(tdo, reportsProfile)) return [];
  return tdo.sql.exec<StoredRow>(`SELECT ${COLUMNS}, sealed FROM reports WHERE expires >= ? ORDER BY seq DESC LIMIT ?`, nowSec(), limit).toArray().map(view);
}
