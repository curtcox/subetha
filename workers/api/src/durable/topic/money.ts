// TopicDO operations on money: the owner's caps and spend, credit leases from the AccountDO,
// charging callers, and reporting activity.
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { rpcError } from "../../errors.ts";
import type { Caller, TopicMeta } from "../../types.ts";
import { accountStub } from "../account.ts";
import { chatMessage as toChatMessage } from "../topic-chat.ts";
import type { ChatActivity, CommandResponse } from "../../chat/types.ts";
import { CHAT_MARKDOWN, commandOf, parse, toPlainText } from "@subetha/sdk/chat";
import { ledgerRef } from "../../ledger-refs.ts";
import type { TopicDO } from "../topic.ts";
import { LEASE_MICROS, LEASE_IDLE_MS, DIRECT_SPENDS, leaseMeta, today, thisMonth } from "./model.ts";

/** What the topic has cost its owner today and this month, for its caps: one row, written on every spend. */
export function topicSpend(tdo: TopicDO): { day: string; today: number; month: string; thisMonth: number } {
  const day = today(), month = thisMonth();
  // Until 2026-12-16 each day and month had a row of its own.
  const t = tdo.kv.get<{ day: string; today: number; month: string; thisMonth: number }>("topic_spend")
    ?? { day, today: tdo.kv.get<number>(`topic_spend:${day}`) ?? 0, month, thisMonth: tdo.kv.get<number>(`topic_spend_month:${month}`) ?? 0 };
  return { day, today: t.day === day ? t.today : 0, month, thisMonth: t.month === month ? t.thisMonth : 0 };
}

export function addTopicSpend(tdo: TopicDO, micros: number) {
  const t = topicSpend(tdo);
  tdo.kv.put("topic_spend", { ...t, today: Math.max(0, t.today + micros), thisMonth: Math.max(0, t.thisMonth + micros) });
}

/**
 * Read-side spend (polls, streams, backlog) also counts toward the topic's daily and monthly caps.
 * Like the owner's publishes (batchesPublish), reads are charged directly until a run of them is
 * long enough to make up for a lease.
 */
export async function spendOwnerCapped(tdo: TopicDO, micros: number): Promise<"ok" | "cap_daily" | "cap_monthly" | "paused" | "account_daily" | "account_monthly" | "broke"> {
  const dailyCap = tdo.meta?.policy.daily_cap_micros;
  const monthlyCap = tdo.meta?.policy.monthly_cap_micros;
  const spent = topicSpend(tdo);
  if (dailyCap != null && spent.today + micros > dailyCap) return "cap_daily";
  if (monthlyCap != null && spent.thisMonth + micros > monthlyCap) return "cap_monthly";
  // Count it before awaiting, so concurrent requests can't all pass the same check.
  addTopicSpend(tdo, micros);
  const now = Date.now();
  tdo.readRun = now - tdo.readAt <= LEASE_IDLE_MS ? tdo.readRun + 1 : 1;
  tdo.readAt = now;
  const paid = await spendOwner(tdo, micros, 0, undefined, 0, tdo.readRun <= DIRECT_SPENDS);
  if (paid !== "ok") {
    addTopicSpend(tdo, -micros);
    return paid;
  }
  return "ok";
}

/** Charges the owner for a read by `caller`, within the topic's caps and the caller's own. */
export async function payRead(tdo: TopicDO, caller: Caller, micros: number): Promise<void> {
  const tracked = await capTokenRead(tdo, caller, micros);
  const paid = await spendOwnerCapped(tdo, micros);
  if (paid === "ok") return;
  if (tracked) await refundTokenRead(tdo, caller, micros);
  throw spendFailureError(tdo, paid, false, micros);
}

/**
 * Token (and OAuth client) spend caps cover everything the token causes, reads included,
 * even though the topic owner pays for reads.
 */
export async function capTokenRead(tdo: TopicDO, caller: Caller, micros: number): Promise<boolean> {
  if (!caller.tokenId || !caller.accountId || (caller.caps.daily == null && caller.caps.total == null && !caller.tokenId.startsWith("dba:"))) return false;
  const r = await accountStub(tdo.env, caller.accountId).trackTokenSpend(caller.tokenId, micros, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
  if (!r.ok && r.code === "spend_cap_exceeded") throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
  return true;
}

export async function refundTokenRead(tdo: TopicDO, caller: Caller, micros: number): Promise<void> {
  if (!caller.tokenId || !caller.accountId || micros <= 0) return;
  await accountStub(tdo.env, caller.accountId).refundTokenSpend(caller.tokenId, micros).catch(() => {});
}

export function spendFailureError(tdo: TopicDO, reason: Exclude<Awaited<ReturnType<typeof spendOwnerCapped>>, "ok">, anonymous = false, required?: number): Error {
  if (reason === "paused") return rpcError("topic_paused", "account is paused");
  if (reason === "cap_daily") return rpcError("spend_cap_exceeded", "topic daily cap reached", { cap: "topic_daily" });
  if (reason === "cap_monthly") return rpcError("spend_cap_exceeded", "topic monthly cap reached", { cap: "topic_monthly" });
  if (reason === "account_daily" || reason === "account_monthly") return rpcError("spend_cap_exceeded", `spend cap reached: ${reason}`, { cap: reason });
  return rpcError(anonymous ? "no_funded_owner" : "insufficient_balance", "topic owner's balance cannot cover delivery", { payer: "topic_owner", ...(required === undefined ? {} : { required_microdollars: required }) });
}

export function withMoney<T>(tdo: TopicDO, fn: () => Promise<T>): Promise<T> {
  const run = tdo.moneyLock.then(fn, fn);
  tdo.moneyLock = run.catch(() => {});
  return run;
}

/**
 * Whether the owner's own publish is paid from a lease, with the rest of what it costs them. A
 * charge writes about 6 rows in the AccountDO; opening and returning a lease writes about 25
 * however many messages it pays for. So messages are charged directly until a run of them is
 * long enough to make up for a lease, or one is already open.
 */
export function batchesPublish(tdo: TopicDO, total: number): boolean {
  const now = Date.now();
  tdo.ownerRun = now - tdo.ownerPublishedAt <= LEASE_IDLE_MS ? tdo.ownerRun + 1 : 1;
  tdo.ownerPublishedAt = now;
  return tdo.ownerRun > DIRECT_SPENDS || tdo.leases.reduce((n, l) => n + l.remaining, 0) >= total;
}

/**
 * Spend µ$ from the owner's credit leases, taking a new lease if needed. `publishMicros` is the
 * part of `micros` that is the owner's own publish, recorded so usage can tell it from delivery.
 * `direct` charges the account instead of opening a lease, for a spend that stands alone.
 */
export function spendOwner(tdo: TopicDO, micros: number, nanos = 0, ownerOverride?: string, publishMicros = 0, direct = false): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
  if (!Number.isSafeInteger(micros) || micros < 0 || !Number.isFinite(nanos) || nanos < 0) throw new Error(`invalid spend: ${micros} µ$ ${nanos} n$`);
  return withMoney(tdo, () => spendOwnerLocked(tdo, micros, Math.ceil(nanos), ownerOverride, publishMicros, direct));
}

async function spendOwnerLocked(tdo: TopicDO, micros: number, nanos: number, ownerOverride?: string, publishMicros = 0, direct = false): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
  if (tdo.accountPaused) return "paused";
  tdo.nanoDebt += nanos;
  const fromNanos = Math.floor(tdo.nanoDebt / 1000);
  const total = micros + fromNanos;
  if (total === 0) {
    tdo.persistMoney();
    return "ok";
  }
  const have = tdo.leases.reduce((n, l) => n + l.remaining, 0);
  if (have < total && direct && tdo.meta) {
    const failed = await chargeOwner(tdo, tdo.meta, total);
    if (failed) tdo.nanoDebt -= nanos;
    else {
      tdo.nanoDebt -= fromNanos * 1000;
      if (nanos || fromNanos) tdo.kv.put("nano_debt", tdo.nanoDebt);
    }
    return failed ?? "ok";
  }
  if (have < total) {
    const leased = await takeLease(tdo, total - have, ownerOverride);
    if (leased !== "ok") {
      tdo.nanoDebt -= nanos;
      return leased;
    }
  }
  let need = total, pub = publishMicros;
  for (const l of tdo.leases) {
    const take = Math.min(l.remaining, need);
    if (pub > 0 && take > 0) {
      const p = Math.min(take, pub);
      if (pub === publishMicros) l.n = (l.n ?? 0) + 1;
      l.pub = (l.pub ?? 0) + p;
      pub -= p;
    }
    l.remaining -= take;
    l.at = Date.now();
    need -= take;
    if (!need) break;
  }
  if (need !== 0) throw new Error(`lease accounting error: ${need} µ$ unpaid`);
  tdo.nanoDebt -= fromNanos * 1000;
  tdo.persistMoney();
  await tdo.ensureAlarm();
  return "ok";
}

/** One charge for owner spend no lease covers: about 8 rows, where a lease takes about 25. */
async function chargeOwner(tdo: TopicDO, meta: TopicMeta, micros: number): Promise<"paused" | "account_daily" | "account_monthly" | "broke" | null> {
  const r = await accountStub(tdo.env, meta.owner).charge(micros, ledgerRef("live", meta.name, ulid()), null, { tokenDaily: null, tokenTotal: null });
  if (r.ok) return null;
  if (r.code === "insufficient_balance") return "broke";
  return r.cap === "account_paused" ? "paused" : r.cap === "account_daily" ? "account_daily" : "account_monthly";
}

/** Give back owner spend for an action that didn't happen (spread across leases, newest first). */
export function refundOwner(tdo: TopicDO, micros: number, nanos = 0) {
  let left = micros;
  for (let i = tdo.leases.length - 1; i >= 0 && left > 0; i--) {
    const l = tdo.leases[i]!;
    const back = Math.min(left, l.granted - l.remaining);
    l.remaining += back;
    left -= back;
  }
  tdo.nanoDebt -= Math.ceil(nanos);
  tdo.persistMoney();
}

async function takeLease(tdo: TopicDO, min: number, ownerOverride?: string): Promise<"ok" | "paused" | "account_daily" | "account_monthly" | "broke"> {
  const owner = ownerOverride ?? tdo.meta?.owner;
  const name = tdo.meta?.name ?? "new";
  if (!owner) return "broke";
  const ref = ledgerRef("lease", name, ulid());
  const r = await accountStub(tdo.env, owner).lease(min, Math.max(min, LEASE_MICROS), ref);
  if (r.granted === 0) {
    if (r.reason === "paused") return "paused";
    if (r.reason === "account_daily") return "account_daily";
    if (r.reason === "account_monthly") return "account_monthly";
    return "broke";
  }
  tdo.leases.push({ ref, granted: r.granted, remaining: r.granted, at: Date.now() });
  tdo.persistMoney();
  return "ok";
}

export function returnLeases(tdo: TopicDO, all: boolean): Promise<void> {
  return withMoney(tdo, async () => {
    if (!tdo.meta) return;
    const now = Date.now();
    // Detach first, so nothing can spend from a lease while its return is in flight.
    const out = tdo.leases.filter((l) => all || now - l.at > LEASE_IDLE_MS || l.remaining === 0);
    if (!out.length) return;
    tdo.leases = tdo.leases.filter((l) => !out.includes(l));
    tdo.persistMoney();
    for (const l of out) {
      try {
        await accountStub(tdo.env, tdo.meta.owner).returnLease(l.ref, l.remaining, leaseMeta(l, tdo.meta.name));
      } catch (e) {
        console.error("returnLease failed", e);
        tdo.leases.push(l);
        tdo.persistMoney();
      }
    }
  });
}

export async function chargeCaller(tdo: TopicDO, caller: Caller, micros: number, ref: string): Promise<void> {
  if (!caller.accountId || micros === 0) return;
  const r = await accountStub(tdo.env, caller.accountId).charge(micros, ref, caller.tokenId, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total });
  if (!r.ok) {
    if (r.code === "insufficient_balance") throw rpcError("insufficient_balance", undefined, { shortfall_usd_micros: r.shortfall, required_microdollars: micros });
    if (r.cap === "account_paused") throw rpcError("topic_paused", "account is paused");
    throw rpcError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
  }
}

/** Tells the room's workspace about a stored post, reply, edit, reaction or delete; failures are only logged. */
export async function reportActivity(tdo: TopicDO, 
  meta: TopicMeta,
  env: Envelope,
  id: string,
  time: number,
  extra: { mentions?: string[]; targetAuthor?: string | null; targetThread?: string; targetText?: string } = {},
) {
  try {
    const ws = meta.policy.chat!.workspace.replace(/^@/, "");
    const c = env.chat!;
    const from = env.from as { account?: string; handle?: string } | undefined;
    let text = "";
    const emoji = c.kind === "react" ? (typeof env.message === "string" ? env.message : (typeof c.emoji === "string" ? c.emoji : "")) : "";
    if (c.kind === "react") {
      text = extra.targetText ? `${emoji} on "${extra.targetText}"`.trim() : emoji;
    } else if (env.enc !== undefined) {
      text = "(encrypted message)";
    } else if (typeof env.message === "string") {
      text = env.content_type === "text/plain" ? env.message : toPlainText(parse(env.message));
    }
    if (!text && Array.isArray(env.attachments)) text = env.attachments.map((a) => `[${(a as { name?: string }).name ?? "file"}]`).join(" ");
    const thread = c.thread ? c.thread.toUpperCase() : extra.targetThread;
    const a: ChatActivity = {
      room: meta.name.slice(meta.name.indexOf("/") + 1), id, kind: c.kind, time,
      ...(thread ? { thread } : {}), ...(c.broadcast ? { broadcast: true } : {}), ...(c.target ? { target: c.target.toUpperCase() } : {}),
      author: from?.account ?? null, ...(from?.handle ? { handle: from.handle } : {}),
      mentions: extra.mentions ?? (Array.isArray(c.mentions) ? c.mentions : []),
      text: [...text].length > 500 ? [...text].slice(0, 499).join("") + "…" : text,
      ...((c.kind === "post" || c.kind === "reply") && env.enc === undefined && typeof env.message === "string" ? { message: env.message, content_type: env.content_type ?? "text/plain" } : {}),
      ...(Array.isArray(c.deny) && c.deny.length ? { deny: c.deny } : {}),
      ...(extra.targetAuthor !== undefined ? { targetAuthor: extra.targetAuthor } : {}),
      ...(emoji ? { emoji } : {}),
    };
    const stub = tdo.env.WORKSPACE.get(tdo.env.WORKSPACE.idFromName(ws)) as unknown as { onChatEvent(a: ChatActivity): Promise<unknown> };
    await stub.onChatEvent(a);
  } catch (e) {
    console.error("chat activity", meta.name, e);
  }
}

/** Hands a stored response, with the invocation it answers, to the workspace (spec/chat.md §3.5). */
export async function routeResponse(tdo: TopicDO, meta: TopicMeta, env: Envelope, id: string) {
  try {
    const ws = meta.policy.chat!.workspace.replace(/^@/, "");
    const target = env.chat!.target!.toUpperCase();
    const cmd = toChatMessage(tdo.sql, meta.name, target);
    const invocation = cmd ? commandOf({ message: cmd.message, chat: { kind: "command" } }) : null;
    if (!invocation) return;
    const from = env.from as { account?: string; handle?: string } | undefined;
    const stub = tdo.env.WORKSPACE.get(tdo.env.WORKSPACE.idFromName(ws)) as unknown as { onCommandResponse(r: CommandResponse): Promise<unknown> };
    await stub.onCommandResponse({
      command: target, invocation, id, by: from?.account ?? "", ...(from?.handle ? { handle: from.handle } : {}),
      message: String(env.message ?? ""), content_type: env.content_type === CHAT_MARKDOWN ? CHAT_MARKDOWN : "text/plain",
      visibility: env.chat!.visibility === "in_channel" ? "in_channel" : "ephemeral",
    });
  } catch (e) {
    console.error("chat command response", meta.name, e);
  }
}
