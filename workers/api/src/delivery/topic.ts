// Topic forwarding (ROUTING_PLAN.md §4): a `topic` endpoint's address is another topic of the same
// account, and a delivery publishes the message there unchanged.
import { topicStub } from "../durable/topic.ts";
import { loadEndpoint, PermanentError, registerSender } from "./senders.ts";

/** A message goes through at most this many forwards; the next one is refused. */
export const MAX_FORWARD_DEPTH = 4;

/** Errors from the target topic worth retrying; anything else is permanent (and dead-letters). */
const RETRYABLE = new Set(["rate_limited", "internal", "provider_unavailable"]);

registerSender("topic", async (job, env) => {
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const depth = (job.fwd?.depth ?? 0) + 1;
  if (depth > MAX_FORWARD_DEPTH) throw new PermanentError(`forward depth limit reached (${MAX_FORWARD_DEPTH})`);
  const r = await topicStub(env, ep.address).publish({
    envelope: job.message,
    caller: { accountId: ep.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
    autoCreateOwner: null, idempotencyKey: null, bodyHash: "", dryRun: false,
    route: job.fwd?.route ?? { mode: job.mode ?? "any", maxCost: null, deny: [], allow: null },
    forward: { from: job.topic, depth },
  });
  if (!r.ok) {
    const msg = `${ep.address}: ${r.error.code}${r.error.message && r.error.message !== r.error.code ? ` (${r.error.message})` : ""}`;
    throw RETRYABLE.has(r.error.code) ? new Error(msg) : new PermanentError(msg);
  }
  return { detail: { topic: ep.address, depth, ...(r.value.duplicate ? { duplicate: true } : {}) } };
});
