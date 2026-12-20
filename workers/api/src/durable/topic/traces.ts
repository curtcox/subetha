// TopicDO operations: delivery traces, acknowledgements and sent markers.
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import type { Caller } from "../../types.ts";
import type { TopicDO } from "../topic.ts";
import { type TraceRecord, isEscalation, deliveryState } from "./model.ts";
import * as deadletters from "./deadletters.ts";
import * as subscribe from "./subscribe.ts";

export function trace(tdo: TopicDO, id: string, data: Record<string, unknown>, expires: number) {
  const key = id.toUpperCase();
  const prev = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", key).toArray()[0];
  const merged = prev ? { ...JSON.parse(prev.json), ...data } : data;
  tdo.sql.exec("INSERT OR REPLACE INTO traces (id, json, expires) VALUES (?, ?, ?)", key, JSON.stringify(merged), expires);
}

export async function recordDelivery(tdo: TopicDO, id: string, event: Record<string, unknown>): Promise<void> {
  const key = id.toUpperCase();
  const prev = tdo.sql.exec<{ json: string; expires: number }>("SELECT json, expires FROM traces WHERE id = ?", key).toArray()[0];
  if (!prev) return;
  const t = JSON.parse(prev.json) as TraceRecord;
  (t.events ??= []).push({ at: Date.now(), ...event });
  // An escalation that just ran out with nobody acknowledging: dead-letter it once, if asked to.
  const policy = tdo.meta?.policy;
  const unacked = !t.unacked_dead_letter && !t.dead_letter_event && !!policy?.dead_letter && (policy.dead_letter_on ?? ["failed"]).includes("unacknowledged")
    && isEscalation(t) && deliveryState(t, tdo.sql.exec("SELECT 1 FROM acks WHERE id = ?", key).toArray().length > 0).state === "unacknowledged";
  if (unacked) t.unacked_dead_letter = true;
  tdo.sql.exec("UPDATE traces SET json = ? WHERE id = ?", JSON.stringify(t), key);
  if (unacked) {
    const s = deliveryState(t, false);
    // Awaited, like a failed delivery's: the flag above is already stored, so this runs once.
    await deadletters.deadLetter(tdo, { id: key, ref: `unacked:${key}`, reason: "unacknowledged", steps: (t.plan ?? []).length, delivered: s.delivered });
  }
}

export async function getTrace(tdo: TopicDO, id: string, caller: Caller): Promise<RpcResult<Record<string, unknown> | null>> {
  return asResult(async () => getTraceInner(tdo, id, caller));
}

function getTraceInner(tdo: TopicDO, id: string, caller: Caller): Record<string, unknown> | null {
  if (!tdo.meta || caller.accountId !== tdo.meta.owner) throw rpcError("forbidden", "only the topic owner can see traces");
  const r = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
  if (!r) return null;
  const acked = tdo.sql.exec<{ time: number; via: string }>("SELECT time, via FROM acks WHERE id = ?", id.toUpperCase()).toArray()[0];
  const t = JSON.parse(r.json) as TraceRecord;
  return { id, ...t, ack: acked ?? null, delivery: deliveryState(t, !!acked) };
}

/** Ack from a subscriber: only callers who can read the topic may stop escalation. */
export async function ackAs(tdo: TopicDO, id: string, via: string, caller: Caller): Promise<RpcResult<boolean>> {
  return asResult(async () => {
    subscribe.checkRead(tdo, caller);
    return ack(tdo, id, via);
  });
}

/**
 * Records a human acknowledgement. Only a message this topic published (still stored, or still
 * traced) can be acked, so an id can't be acked before it is published; the first ack wins and a
 * repeat changes nothing. Returns false for an unknown or expired id.
 */
export async function ack(tdo: TopicDO, id: string, via: string): Promise<boolean> {
  const key = id.toUpperCase();
  const now = Math.floor(Date.now() / 1000);
  const known = tdo.sql.exec("SELECT 1 FROM messages WHERE id = ? AND expires >= ? UNION ALL SELECT 1 FROM traces WHERE id = ? AND expires >= ?", key, now, key, now).toArray().length > 0;
  if (!known) return false;
  tdo.sql.exec("INSERT OR IGNORE INTO acks (id, time, via) VALUES (?, ?, ?)", key, Date.now(), via);
  return true;
}

export async function markSent(tdo: TopicDO, ref: string): Promise<void> {
  tdo.sql.exec("INSERT OR IGNORE INTO sent (ref, at) VALUES (?, ?)", ref, Date.now());
}

export async function wasSent(tdo: TopicDO, ref: string): Promise<boolean> {
  return tdo.sql.exec("SELECT 1 FROM sent WHERE ref = ?", ref).toArray().length > 0;
}
