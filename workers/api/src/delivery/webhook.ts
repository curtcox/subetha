import { cronlyTransportUrl } from "./cronly-webhooks.ts";
// Webhook delivery: POST the envelope as JSON, HMAC-signed like Stripe:
//   X-SubEtha-Signature: t=<unix>,v1=<hex hmac-sha256(secret, "<t>.<body>")>
import type { Envelope } from "@subetha/sdk/protocol";
import { hmacSha256Hex } from "../crypto.ts";
import { httpFailure, loadEndpoint, PermanentError, registerSender } from "./senders.ts";
import { chatPayload, chatTransportUrl, isChatFormat } from "./chat-webhooks.ts";
import { sendAsMe } from "../as-me.ts";
import { removeEndpoint } from "../endpoint-model.ts";
import { mcpEventRequest } from "../mcp-events.ts";

export async function signWebhook(secret: string, body: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacSha256Hex(secret, `${t}.${body}`)}`;
}

export interface WebhookRequest { method: "POST"; url: string; headers: Record<string, string>; body: string }

/** The exact request a webhook delivery sends (shared with the endpoint inspector). */
export async function webhookRequest(url: string, secret: string, topic: string, message: Envelope, format?: unknown): Promise<WebhookRequest> {
  // A chat format posts the chat service's own payload (chat-webhooks.ts); the URL is the credential.
  if (isChatFormat(format)) return { method: "POST", url, headers: { "content-type": "application/json", "user-agent": "SubEtha-Webhook/1" }, body: JSON.stringify(chatPayload(format, topic, message)) };
  const body = JSON.stringify(message);
  return {
    method: "POST",
    url,
    headers: {
      "content-type": "application/json",
      "user-agent": "SubEtha-Webhook/1",
      "x-subetha-topic": topic,
      "x-subetha-message-id": message.id ?? "",
      "x-subetha-signature": await signWebhook(secret, body),
    },
    body,
  };
}

/** Sends a webhook request; redirects are refused (one could point back at the relay or somewhere private). */
export function sendWebhook(req: WebhookRequest): Promise<Response> {
  return fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: "manual", signal: AbortSignal.timeout(10_000) });
}

export async function checkWebhookResponse(r: Response): Promise<void> {
  if (r.status >= 300 && r.status < 400) throw httpFailure(400, `webhook redirected (${r.status}); configure the final URL`);
  if (!r.ok) throw httpFailure(r.status, await r.text());
}

registerSender("webhook", async (job, env) => {
  const ep = await loadEndpoint(env, job.sub.endpoint);
  const format = ep.cfg.format;
  // Posts as the owner through devicebasedauth.org's vendor proxy (as-me.ts, DBA B17 VX11).
  // `app` mode posts as devicebasedauth.org's own Chat app, the same way (DBA B16 GO6).
  if (format === "as_me" || format === "app") return sendAsMe(job, env, ep);
  // An MCP Events subscription (mcp-events.ts): Standard Webhooks, until it ends.
  if (format === "mcp_events") {
    if (Number(ep.cfg.expires_at) <= Date.now()) {
      await removeEndpoint(env, job.owner, ep.id);
      throw new PermanentError("the MCP event subscription ended");
    }
    const r = await sendWebhook(await mcpEventRequest(ep.address, ep.cfg, job.topic, job.message));
    await checkWebhookResponse(r);
    return { detail: { status: r.status } };
  }
  const url = format === "cronly" ? cronlyTransportUrl(ep.address, env) : isChatFormat(format) ? chatTransportUrl(format, ep.address, env) : ep.address;
  const r = await sendWebhook(await webhookRequest(url, String(ep.cfg.secret ?? ""), job.topic, job.message, ep.cfg.format));
  await checkWebhookResponse(r);
  return { detail: { status: r.status } };
});
