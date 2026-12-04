// MQTT delivery via the hosted MQTT gateway (gateways/mqtt): HMAC-signed POST to its /deliver.
import { signWebhook } from "./webhook.ts";
import { httpFailure, loadEndpoint, PermanentError, registerSender } from "./senders.ts";

/** Validates a concrete MQTT publish topic (1..256 UTF-8 bytes, no wildcards or control chars). */
export function isValidMqttTopic(topic: string): boolean {
  if (!topic || topic !== topic.trim()) return false;
  if (new TextEncoder().encode(topic).length > 256) return false;
  if (/[#+\x00-\x1f\x7f]/.test(topic)) return false;
  return true;
}

registerSender("mqtt", async (job, env) => {
  if (!env.MQTT_GATEWAY_URL || !env.MQTT_GATEWAY_SECRET) throw new PermanentError("MQTT gateway is not configured");
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const qos = ep.cfg.qos === 0 || ep.cfg.qos === 1 || ep.cfg.qos === 2 ? ep.cfg.qos : 1;
  const retain = ep.cfg.retain === true;
  const body = JSON.stringify({ mqtt_topic: ep.address, qos, retain, topic: job.topic, message: job.message });
  const r = await fetch(`${env.MQTT_GATEWAY_URL.replace(/\/$/, "")}/deliver`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-subetha-signature": await signWebhook(env.MQTT_GATEWAY_SECRET, body) },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw httpFailure(r.status, await r.text());
  return {};
});
