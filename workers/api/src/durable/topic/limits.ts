// TopicDO operations: a forwarded message's cost cap (ROUTING_PLAN.md [R14]) and the topic's
// rate and chat limits.
import type { Envelope } from "@subetha/sdk/protocol";
import { rpcError } from "../../errors.ts";
import type { TopicMeta } from "../../types.ts";
import { chatLimits } from "../../chat/limits.ts";
import type { TopicDO } from "../topic.ts";
import type { TraceRecord } from "./model.ts";

function chainOf(tdo: TopicDO, id: string): TraceRecord["chain"] {
  const r = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", id.toUpperCase()).toArray()[0];
  return r ? (JSON.parse(r.json) as TraceRecord).chain : undefined;
}

/** What `topic` may still spend of the cap of a message first published here; 0 once its trace is gone. */
export async function chainLeft(tdo: TopicDO, id: string, topic: string): Promise<number> {
  const c = chainOf(tdo, id);
  if (!c) return 0;
  const others = Object.entries(c.claims).reduce((n, [t, v]) => (t === topic ? n : n + v), 0);
  return Math.max(0, c.max_cost_micros - others);
}

/**
 * Claims `micros` of the cap for `topic`'s deliveries, replacing its earlier claim so a retried
 * forward counts once. False if that's over the cap, unless forced (live deliveries are always made).
 */
export async function chainClaim(tdo: TopicDO, id: string, topic: string, micros: number, force: boolean): Promise<boolean> {
  const key = id.toUpperCase();
  const r = tdo.sql.exec<{ json: string }>("SELECT json FROM traces WHERE id = ?", key).toArray()[0];
  const t = r ? (JSON.parse(r.json) as TraceRecord) : null;
  if (!t?.chain) return micros === 0 || force;
  const others = Object.entries(t.chain.claims).reduce((n, [k, v]) => (k === topic ? n : n + v), 0);
  if (micros > 0 && !force && others + micros > t.chain.max_cost_micros) return false;
  t.chain.claims[topic] = micros;
  tdo.sql.exec("UPDATE traces SET json = ? WHERE id = ?", JSON.stringify(t), key);
  return true;
}

export function topicRateLimit(tdo: TopicDO, nowMs: number, meta: TopicMeta | null = tdo.meta) {
  const rate = meta?.policy.rate_per_min;
  if (!rate) return;
  const burst = meta?.policy.burst ?? rate;
  if (!tdo.rateBucket) tdo.rateBucket = { tokens: burst, at: nowMs };
  const elapsed = Math.max(0, nowMs - tdo.rateBucket.at);
  const tokens = Math.min(burst, tdo.rateBucket.tokens + (elapsed / 60_000) * rate);
  if (tokens < 1) throw rpcError("rate_limited", "topic rate limit exceeded");
  tdo.rateBucket = { tokens: tokens - 1, at: nowMs };
}

/** A member's chat event against the abuse limits (chat/limits.ts); a dry run only checks the message. */
export function chatLimit(tdo: TopicDO, env: Envelope, dryRun: boolean) {
  const L = chatLimits(tdo.env);
  const c = env.chat!;
  const from = env.from as { account?: string; kind?: string } | undefined;
  const mentions = Array.isArray(c.mentions) ? c.mentions : [];
  if (mentions.length > L.maxMentions) throw rpcError("invalid_message", `a message can mention at most ${L.maxMentions} people`);
  if (dryRun || !from?.account) return;
  const bot = from.kind === "bot" || from.kind === "agent";
  const mem = tdo.chatAccess?.members[from.account];
  const perMin = mem?.rate_per_min ?? (bot ? L.botPerMin : L.humanPerMin);
  const burst = mem?.burst ?? (bot ? L.botBurst : L.humanBurst);
  const r = tdo.chatBuckets.take(`m:${from.account}`, perMin / 60_000, burst);
  if (!r.ok) throw rpcError("rate_limited", `slow down: ${bot ? "bots and agents" : "members"} can send ${perMin} events a minute in a room`, { retry_after_s: r.retryAfterS });
  if ((c.kind === "post" || c.kind === "reply" || c.kind === "edit") && mentions.some((m) => m === "channel" || m === "here" || m === "everyone")) {
    const b = tdo.chatBuckets.take(`b:${from.account}`, L.broadPerHour / 3_600_000, L.broadPerHour);
    if (!b.ok) throw rpcError("rate_limited", `@channel, @here and @everyone: at most ${L.broadPerHour} an hour in a room`, { retry_after_s: b.retryAfterS });
  }
}

export function anonRateLimit(tdo: TopicDO, nowMs: number, meta: TopicMeta | null = tdo.meta) {
  const minute = Math.floor(nowMs / 60000);
  if (tdo.anonWindow.minute !== minute) tdo.anonWindow = { minute, count: 0 };
  if (tdo.anonWindow.count >= (meta?.policy.anon_rate_per_min ?? 60)) throw rpcError("rate_limited");
  tdo.anonWindow.count++;
}

export function messageById(tdo: TopicDO, id: string): Envelope | null {
  const r = tdo.sql.exec<{ json: string }>("SELECT json FROM messages WHERE id = ?", id.toUpperCase()).toArray()[0];
  return r ? JSON.parse(r.json) : null;
}
