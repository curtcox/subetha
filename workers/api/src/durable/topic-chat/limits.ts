// What a member may send in a room (chat/limits.ts).
import type { Envelope } from "@subetha/sdk/protocol";
import { chatLimits } from "../../chat/limits.ts";
import { rpcError } from "../../errors.ts";
import type { ChatTopicDO } from "./topic.ts";

/** A member's chat event against the abuse limits (chat/limits.ts); a dry run only checks the message. */
export function chatLimit(tdo: ChatTopicDO, env: Envelope, dryRun: boolean) {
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
