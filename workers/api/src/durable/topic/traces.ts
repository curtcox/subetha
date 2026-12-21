// TopicDO operations: delivery traces, acknowledgements and sent markers.
import { asResult, rpcError, type RpcResult } from "../../errors.ts";
import type { Caller } from "../../types.ts";
import type { TopicDO } from "../topic.ts";
import { type TraceRecord, isEscalation, deliveryState } from "./model.ts";
import * as config from "./config.ts";
import * as deadletters from "./deadletters.ts";
import * as subscribe from "./subscribe.ts";

const ADDRESS_KEYS = new Set(["address", "endpoint", "location", "to", "topic", "url"]);
const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const EMAIL_TEXT_RE = /\b[^\s@<>()",;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_TEXT_RE = /(?<![\w+])\+\d{7,15}\b/g;

function redactText(text: string, addresses: readonly string[]): string {
  let out = text;
  for (const addr of addresses) {
    if (addr.length >= 6) out = out.replaceAll(addr, "[redacted]");
  }
  return out
    .replace(URL_RE, "[redacted]")
    .replace(EMAIL_TEXT_RE, "[redacted]")
    .replace(PHONE_TEXT_RE, "[redacted]");
}

function redactDetail(detail: unknown, addresses: readonly string[]): unknown {
  if (typeof detail === "string") return redactText(detail, addresses);
  if (Array.isArray(detail)) return detail.map((v) => redactDetail(v, addresses));
  if (!detail || typeof detail !== "object") return detail;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail as Record<string, unknown>)) {
    if (ADDRESS_KEYS.has(k)) continue;
    out[k] = redactDetail(v, addresses);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Strips endpoint addresses and raw provider error bodies from a trace returned to non-admin subscribers. */
function redactTrace(tdo: TopicDO, t: TraceRecord): TraceRecord {
  const addresses = [...new Set(config.queuedSubs(tdo).map((s) => s.address).filter((a): a is string => typeof a === "string" && a.length > 0))]
    .sort((a, b) => b.length - a.length);
  const out: TraceRecord = { ...t };
  if (t.chain) {
    const topicName = tdo.meta?.name;
    out.chain = {
      max_cost_micros: t.chain.max_cost_micros,
      claims: topicName && t.chain.claims[topicName] !== undefined ? { [topicName]: t.chain.claims[topicName] } : {},
    };
  }
  if (Array.isArray(t.events)) {
    out.events = t.events.map((ev) => {
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(ev)) {
        if (k === "address" || k === "endpoint" || k === "location" || k === "to" || k === "url") continue;
        if (k === "detail") {
          const d = redactDetail(v, addresses);
          if (d !== undefined) clean.detail = d;
          continue;
        }
        if (k === "error" && typeof v === "string") {
          const http = /^HTTP (\d{3})\b/.exec(v);
          let err = http ? `HTTP ${http[1]}` : v;
          if (!http && ev.transport === "topic") err = err.replace(/^[^:\s]+:\s+/, "[redacted]: ");
          clean.error = redactText(err, addresses);
          continue;
        }
        clean[k] = v;
      }
      return clean;
    });
  }
  return out;
}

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

export async function getTrace(tdo: TopicDO, id: string, caller: Caller, admin = true): Promise<RpcResult<Record<string, unknown> | null>> {
  return asResult(async () => getTraceInner(tdo, id, caller, admin));
}

function getTraceInner(tdo: TopicDO, id: string, caller: Caller, admin: boolean): Record<string, unknown> | null {
  if (!tdo.meta || caller.accountId !== tdo.meta.owner) throw rpcError("forbidden", "only the topic owner can see traces");
  if (!admin && !tdo.canRead(caller)) throw rpcError("forbidden", "not allowed to read this topic");
  const r = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
  if (!r) return null;
  const acked = tdo.sql.exec<{ time: number; via: string }>("SELECT time, via FROM acks WHERE id = ?", id.toUpperCase()).toArray()[0];
  const t = JSON.parse(r.json) as TraceRecord;
  const body = admin ? t : redactTrace(tdo, t);
  return { id, ...body, ack: acked ?? null, delivery: deliveryState(t, !!acked) };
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
