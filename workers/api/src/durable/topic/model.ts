// TopicDO's records, limits and the small functions its operations share.
import type { Envelope, Transport } from "@subetha/sdk/protocol";
import { tagsMatch } from "../../routing.ts";
import type { Caller, SubscriptionFilter } from "../../types.ts";
import type { DeadLetterReason, PlannedDelivery } from "../../model.ts";

export const LEASE_MICROS = 10_000; // 1¢
export const LEASE_IDLE_MS = 60_000;
/** The owner's messages, or reads, in a row (none LEASE_IDLE_MS after the last) charged directly before a lease is opened. */
export const DIRECT_SPENDS = 4;
export const DEFAULT_RETENTION_S = 12 * 3600;
export const MAX_RETENTION_S = 30 * 86400;
/** How long a trace outlives the last escalation step of its message. */
export const TRACE_GRACE_S = 3600;
/** Minimum chat-archive rent (nano-dollars = 50 µ$) accrued before billing (TASKS.md ^rent-billing-ledger-writes). */
export const ARCHIVE_RENT_BATCH_NANOS = 50_000;
const LIVE_TRANSPORTS = new Set(["ws", "sse", "poll"]);

export interface TraceRecord {
  plan?: PlannedDelivery[];
  /** A message with a cost cap: the cap, and what each topic's deliveries have claimed of it ([R14]). */
  chain?: { max_cost_micros: number; claims: Record<string, number> };
  events?: { sub?: string; transport?: string; result?: string; [k: string]: unknown }[];
  [k: string]: unknown;
}

const isOutcome = (r: string) => r === "delivered" || r === "failed" || r === "retrying" || r === "not sent" || r.startsWith("skipped");

/** The plan has a step that waits for an ack (`after_s`): an escalation that can run out. */
export const isEscalation = (t: TraceRecord) => (t.plan ?? []).some((d) => !LIVE_TRANSPORTS.has(d.transport) && d.after_s > 0);

export type DeliveryStateName = "acknowledged" | "pending" | "unacknowledged" | "undelivered";

/**
 * A message's delivery state, from its trace (P2PMFA alert contract, docs/alerts.md). A provider
 * or connection receipt is never an acknowledgement: only an ack makes a message `acknowledged`.
 * `pending`: some escalation step has not run yet. `unacknowledged`: every step has run (the
 * escalation is exhausted), at least one reached a connection or a provider, and nobody acked.
 * `undelivered`: every step has run and none reached anyone (refused, failed or skipped).
 */
export function deliveryState(t: TraceRecord, acked: boolean): { state: DeliveryStateName; delivered: number; pending: number; failed: number; skipped: number; not_sent: number } {
  const plan = t.plan ?? [];
  const last = new Map<string, string>();
  // Only delivery outcomes count: notes such as "dead-lettered" or "redelivery queued" don't.
  for (const e of t.events ?? []) if (e.sub && e.result && isOutcome(e.result)) last.set(e.sub, e.result);
  let delivered = 0, pending = 0, failed = 0, skipped = 0, notSent = 0;
  for (const d of plan) {
    if (LIVE_TRANSPORTS.has(d.transport)) { delivered++; continue; }
    const r = last.get(d.subscriber);
    if (r === undefined || r === "retrying") pending++;
    else if (r === "delivered") delivered++;
    else if (r === "failed") failed++;
    else if (r === "not sent") notSent++;
    else if (r.startsWith("skipped")) skipped++;
    else pending++;
  }
  const state: DeliveryStateName = acked ? "acknowledged" : pending ? "pending" : delivered ? "unacknowledged" : "undelivered";
  return { state, delivered, pending, failed, skipped, not_sent: notSent };
}
export const ALARM_MS = 60_000;
/** The search re-index (SEARCH_INDEX_VERSION): hot messages and archive segments each alarm takes. */
/** Transports mechanism paid_escalation covers. */
export const PAID_PHONE: ReadonlySet<string> = new Set(["sms", "voice", "whatsapp"]);

/** One delivery that can't be made (deadLetter). `ref` is its reservation, so retries are idempotent. */
export interface DeadLetterInfo {
  id: string;
  ref: string;
  reason: DeadLetterReason;
  /** The one delivery that failed (absent for `unacknowledged`, which is about the whole message). */
  sub?: string;
  endpoint?: string;
  transport?: Transport;
  error?: string;
  attempts?: number;
  /** `unacknowledged`: how many steps the plan had and how many reached someone. */
  steps?: number;
  delivered?: number;
}
/**
 * A subscription's dead letters this hour, and how many the cap held back. `held`: the hourly count
 * couldn't be sent, so it waits for the next dead letter.
 */
export interface DeadLetterCount { hour: number; n: number; suppressed: number; held?: boolean; sub?: string; endpoint?: string; transport?: Transport }
export const RENT_FLUSH_MICROS = 30;
export const MAX_BACKLOG = 1000;
export const MAX_CLOCK_SKEW_S = 300;
export const MAX_MESSAGE_AGE_S = 7 * 86400;

/** `pub` and `n`: the part of it spent on the owner's own publishes, and how many. */
export interface Lease { ref: string; granted: number; remaining: number; at: number; pub?: number; n?: number }
/** The capped token or DBA credential/month identity a connection's hourly rent also counts against. */
export interface RentToken { id: string; account: string; daily: number | null; total: number | null }
/** One live connection. HTTP streams are held by the Worker (stream.ts), which reads the topic over a socket with `sse` set. `since`: rent is owed from here (ms). */
export interface WsAttachment { id: string; since: number; sse?: boolean; filter: SubscriptionFilter; tokenId?: string | null; deviceId?: string | null; signin?: string; account?: string | null; rentToken?: RentToken | null }
/** As capTokenRead: capped tokens and every DBA credential identity carry what their connections cost. */
export const rentTokenOf = (c: Caller): RentToken | null =>
  c.tokenId && c.accountId && (c.caps.daily != null || c.caps.total != null || c.tokenId.startsWith("dba:")) ? { id: c.tokenId, account: c.accountId, daily: c.caps.daily, total: c.caps.total } : null;

export interface SubscribeParams {
  format: "json" | "sse" | "raw" | "ws";
  since: string | null;
  filter: SubscriptionFilter;
  caller: Caller;
  poll: boolean;
  /** Optional transport override for policy/metering (e.g. "mcp" from the MCP worker). */
  transport?: "ws" | "sse" | "poll" | "mcp";
  /** Poll just this message (an app fetching what a trimmed push left out). */
  id?: string;
  /** Charge this account instead of the topic's owner (a member's personal feed; poll only). */
  payer?: string;
  /** Return, and charge for, only the newest this many messages (poll only). */
  newest?: number;
}

/** What a returned lease was spent on, for usage.ts and the operator's metering (leasePublishes). */
export const leaseMeta = (l: Lease, topic: string) => `${l.pub ? `pub=${l.pub} n=${l.n ?? 0} ` : ""}topic=${topic}`;
export const today = () => new Date().toISOString().slice(0, 10);
export const thisMonth = () => new Date().toISOString().slice(0, 7);

export function matchesFilter(m: Envelope, f: SubscriptionFilter): boolean {
  if (f.priority?.length && !f.priority.includes(m.priority ?? 3)) return false;
  return tagsMatch(f, m.tags);
}

export function idMatch(list: string[] | undefined, c: Caller): boolean {
  if (!list) return false;
  return [c.accountId, c.tokenId, c.deviceId].some((x) => x !== null && list.includes(x));
}
