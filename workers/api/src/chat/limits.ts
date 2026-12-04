// Chat abuse limits (CHAT_PLAN.md Phase 9, §10 risks): what a member can do in a room per minute,
// how many people one message can ping, and how fast members open DMs and make invites. The relay
// enforces them; the operator tunes them with Worker variables (docs/chat-operations.md).
import type { Env } from "../types.ts";

export interface ChatLimits {
  /** Chat events (posts, replies, edits, reactions, pins, deletes) per member per room per minute, and the burst. */
  humanPerMin: number; humanBurst: number;
  /** The same for bots and agents (Slack's apps get about one a second). */
  botPerMin: number; botBurst: number;
  /** Handles one message can mention. */
  maxMentions: number;
  /** @channel, @here and @everyone per member per room per hour. */
  broadPerHour: number;
  /** New DMs a member opens per day, and invites a member makes per day. */
  dmsPerDay: number; invitesPerDay: number;
  /** Invites a workspace keeps open at once. */
  openInvites: number;
}

export const DEFAULT_CHAT_LIMITS: ChatLimits = {
  humanPerMin: 60, humanBurst: 20,
  botPerMin: 30, botBurst: 10,
  maxMentions: 50, broadPerHour: 10,
  dmsPerDay: 100, invitesPerDay: 50, openInvites: 200,
};

const VARS: Record<keyof ChatLimits, string> = {
  humanPerMin: "CHAT_RATE_PER_MIN", humanBurst: "CHAT_RATE_BURST",
  botPerMin: "CHAT_BOT_RATE_PER_MIN", botBurst: "CHAT_BOT_RATE_BURST",
  maxMentions: "CHAT_MAX_MENTIONS", broadPerHour: "CHAT_BROAD_MENTIONS_PER_HOUR",
  dmsPerDay: "CHAT_DMS_PER_DAY", invitesPerDay: "CHAT_INVITES_PER_DAY", openInvites: "CHAT_OPEN_INVITES",
};

/** The limits in force: each Worker variable that is a positive number replaces its default. */
export function chatLimits(env: Env): ChatLimits {
  const out = { ...DEFAULT_CHAT_LIMITS };
  const vars = env as unknown as Record<string, unknown>;
  for (const [k, name] of Object.entries(VARS) as [keyof ChatLimits, string][]) {
    const v = Number(vars[name]);
    if (vars[name] !== undefined && vars[name] !== "" && Number.isFinite(v) && v > 0) out[k] = v;
  }
  return out;
}

/** Token buckets in memory (a Durable Object's): `take` refuses with the seconds until one is free. */
export class Buckets {
  private readonly b = new Map<string, { tokens: number; at: number }>();
  take(key: string, perMs: number, burst: number, now = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
    const cur = this.b.get(key) ?? { tokens: burst, at: now };
    const tokens = Math.min(burst, cur.tokens + Math.max(0, now - cur.at) * perMs);
    if (tokens < 1) return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
    this.b.set(key, { tokens: tokens - 1, at: now });
    // Forget idle members now and then, so the map stays small.
    if (this.b.size > 5000) for (const [k, v] of this.b) if (now - v.at > 3_600_000) this.b.delete(k);
    return { ok: true };
  }
}
