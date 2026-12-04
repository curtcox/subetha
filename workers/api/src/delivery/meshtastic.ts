// Meshtastic / LoRa delivery via the hosted gateway (gateways/meshtastic): HMAC-signed POST to /deliver.
import { signWebhook } from "./webhook.ts";
import { httpFailure, loadEndpoint, PermanentError, registerSender } from "./senders.ts";

/** Meshtastic node id (`!a1b2c3d4`) for direct messages, or `channel:0`..`channel:7` for broadcast. */
export const MESHTASTIC_ADDR_RE = /^(?:![0-9a-f]{8}|channel:[0-7])$/i;

registerSender("meshtastic", async (job, env) => {
  if (!env.MESHTASTIC_GATEWAY_URL || !env.MESHTASTIC_GATEWAY_SECRET) throw new PermanentError("Meshtastic gateway is not configured");
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const body = JSON.stringify({ destination: ep.address, topic: job.topic, message: job.message });
  const r = await fetch(`${env.MESHTASTIC_GATEWAY_URL.replace(/\/$/, "")}/deliver`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-subetha-signature": await signWebhook(env.MESHTASTIC_GATEWAY_SECRET, body) },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw httpFailure(r.status, await r.text());
  return {};
});
