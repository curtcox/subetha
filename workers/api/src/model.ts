// Plain data types shared by the relay and by pure modules that the site bundles (routing,
// telephony units). No Cloudflare globals here, so apps/site can typecheck against it.
import type { ReportsPolicy } from "./report-policy.ts";
import type { Transport } from "@subetha/sdk/protocol";

/**
 * `failed`: a delivery failed for good. `not_sent`: its payment reservation was refused.
 * `unacknowledged`: an escalation ran every step and nobody acknowledged the message.
 */
export type DeadLetterReason = "failed" | "not_sent" | "unacknowledged";
export const DEAD_LETTER_REASONS: readonly DeadLetterReason[] = ["failed", "not_sent", "unacknowledged"];
export const DEFAULT_DEAD_LETTER_PER_HOUR = 60;
/** A message goes through at most this many topic forwards; the next one is refused. */
export const MAX_FORWARD_DEPTH = 4;
/** A dry run plans at most this many forwarded-to topics (each is charged as an API request). */
export const MAX_DRY_RUN_FORWARDS = 32;

export interface TopicPolicy {
  /** Anyone may publish (charged to the owner, rate-limited and capped). */
  public_publish?: boolean;
  /** Anyone may subscribe to a namespaced topic. Secret (t_) topics are always readable by name. */
  public_read?: boolean;
  anon_rate_per_min?: number;
  anon_daily_cap_micros?: number;
  /** Topic-wide publish rate limit (messages per minute) and optional burst size. */
  rate_per_min?: number;
  burst?: number;
  require_signature?: boolean;
  /** Account ids, token ids, or device ids allowed to publish besides the owner. */
  allowed_publishers?: string[];
  allowed_readers?: string[];
  allow_transports?: Transport[];
  deny_transports?: Transport[];
  max_cost_per_message_micros?: number;
  daily_cap_micros?: number;
  monthly_cap_micros?: number;
  retention_s?: number;
  paused?: boolean;
  /** Minimum message priority for a transport, e.g. { sms: 4 }. */
  min_priority?: Partial<Record<Transport, number>>;
  /** Inbound email senders allowed to publish via topic@in.subetha.us ("*" = anyone). */
  email_senders?: string[];
  /** "HH:MM"–"HH:MM" (optional IANA tz, default UTC): paid transports are suppressed. */
  quiet_hours?: { start: string; end: string; tz?: string };
  /** Topic (same owner) that receives an event when a delivery from this topic can't be made. */
  dead_letter?: string;
  /** Which outcomes are dead-lettered (default ["failed"]). */
  dead_letter_on?: DeadLetterReason[];
  /** Most dead-letter events per subscription per hour (default 60); the rest are counted. */
  dead_letter_per_hour?: number;
  /** Problem reports from anyone, sealed to the owner (REPORTS_PLAN.md). Off when absent. */
  reports?: ReportsPolicy;
  /** Chat topics only, set by the workspace (spec/chat.md §2); never by PUT /v1/topics. */
  chat?: { workspace: string; kind: "channel" | "dm" | "member" | "command"; /** Member topics: whose they are. */ member?: string };
}

/** The fields of a topic's policy that the relay's core reads. Any other belongs to a profile (profiles.ts). */
export const POLICY_FIELDS: Record<Exclude<keyof TopicPolicy, "reports" | "chat">, true> = {
  public_publish: true, public_read: true, anon_rate_per_min: true, anon_daily_cap_micros: true, rate_per_min: true, burst: true,
  require_signature: true, allowed_publishers: true, allowed_readers: true, allow_transports: true, deny_transports: true,
  max_cost_per_message_micros: true, daily_cap_micros: true, monthly_cap_micros: true, retention_s: true, paused: true,
  min_priority: true, email_senders: true, quiet_hours: true, dead_letter: true, dead_letter_on: true, dead_letter_per_hour: true,
};

export interface SubscriptionFilter {
  priority?: number[];
  /** Every one of these tags must be on the message (ntfy's meaning of `tags`). */
  tags?: string[];
  /** At least one of these tags must be on the message. */
  tags_any?: string[];
}

export interface QueuedSubscription {
  id: string;
  transport: Transport;
  /** Endpoint id (email, phone, webhook, slack channel, push subscription…). */
  endpoint: string;
  /** Endpoint address (email, E.164 number, URL, channel id, push subscription JSON, LXMF hash). */
  address?: string;
  filter?: SubscriptionFilter;
  /** Escalation: deliver via this transport only if unacked after `after_s` seconds. */
  after_s?: number;
  min_priority?: number;
  /** ISO country of an SMS/voice number outside the US: priced per destination (PLAN §8, rule 5). */
  country?: string;
  /**
   * Who pays this subscription's deliveries when it isn't the topic owner: a chat member's paid
   * transports on their own inbox (spec/chat.md §8.3).
   */
  payer?: string;
}

export interface PlannedDelivery {
  subscriber: string; // opaque, only shown to the owner in traces
  transport: Transport;
  sku: string | null;
  cost_micros: number;
  after_s: number;
}
