// Inbound Twilio hooks (voice acks and status, SMS, MMS and WhatsApp) and the Web Push click ack.
import { endpointQueries } from "./endpoint-queries.ts";
import type { Context } from "hono";
import { isTopic, MAX_MESSAGE_BYTES } from "@subetha/sdk/protocol";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountTier } from "./accounts.ts";
import { discardAttachment, recordAttachment, storeAttachment } from "./attachments.ts";
import { timingSafeEqual } from "./crypto.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError, unwrap } from "./errors.ts";
import { webpushAckToken } from "./delivery/webpush.ts";
import { ackToken, fetchInboundMedia, smsSegments, verifyTwilioSignature, voiceMinutes } from "./delivery/twilio.ts";
import { emitMetric, estimatedCostMicros } from "./telemetry.ts";
import { truncateUtf8 } from "./text.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { type EndpointRecord, maskAddress, syncTopicSubscriptions } from "./endpoint-model.ts";
import type { App, Vars } from "./http.ts";

export function registerTwilioHooks(app: App) {
  // ---------------- Twilio inbound ----------------
  const twilioParams = async (c: Context<Vars>) => {
    const form = await c.req.formData();
    const params: Record<string, string> = {};
    form.forEach((v, k) => { params[k] = String(v); });
    const url = `${c.env.BASE_URL}${new URL(c.req.url).pathname}${new URL(c.req.url).search}`;
    if (!c.env.TWILIO_AUTH_TOKEN || !(await verifyTwilioSignature(c.env.TWILIO_AUTH_TOKEN, url, params, c.req.header("x-twilio-signature") ?? null))) throw new ApiError("unauthorized", "bad Twilio signature");
    return params;
  };
  const twiml = (c: Context<Vars>, body = "<Response/>") => c.body(body, 200, { "content-type": "text/xml" });

  app.post("/v1/hooks/twilio/voice-ack", async (c) => {
    const params = await twilioParams(c);
    const topic = c.req.query("topic") ?? "", id = c.req.query("id") ?? "";
    const tok = c.req.query("t") ?? "";
    if (!isTopic(topic) || !timingSafeEqual(tok, await ackToken(c.env.TWILIO_AUTH_TOKEN!, topic, id))) throw new ApiError("forbidden");
    if (params.Digits === "1") {
      if (!(await topicStub(c.env, topic).ack(id, "voice"))) return twiml(c, "<Response><Say>This alert has expired. Goodbye.</Say></Response>");
      return twiml(c, "<Response><Say>Acknowledged. Goodbye.</Say></Response>");
    }
    return twiml(c, "<Response><Say>Not acknowledged. Goodbye.</Say></Response>");
  });

  // Web Push notification click: /sw.js POSTs the push's ack_url (no credential, so no CORS
  // preflight; static web apps send it with mode "no-cors").
  app.post("/v1/hooks/webpush/ack", async (c) => {
    const topic = c.req.query("topic") ?? "", id = c.req.query("id") ?? "", tok = c.req.query("t") ?? "";
    if (!c.env.VAPID_PRIVATE_KEY || !isTopic(topic) || !id || !timingSafeEqual(tok, await webpushAckToken(c.env, topic, id))) throw new ApiError("forbidden");
    if (!(await topicStub(c.env, topic).ack(id, "webpush"))) throw new ApiError("not_found", "no such message on this topic (unknown or expired)");
    return c.json({ acked: true }, 200, { "access-control-allow-origin": "*" });
  });

  // Call finished: settle the reservation to the billed minutes (never more than reserved).
  app.post("/v1/hooks/twilio/voice-status", async (c) => {
    const params = await twilioParams(c);
    const acct = c.req.query("acct") ?? "", ref = c.req.query("ref") ?? "", max = Number(c.req.query("max") ?? 0);
    const tok = c.req.query("t") ?? "";
    if (!timingSafeEqual(tok, await ackToken(c.env.TWILIO_AUTH_TOKEN!, acct, `${ref}:${max}`))) throw new ApiError("forbidden");
    const dur = Math.max(0, Number(params.CallDuration ?? 0) || 0);
    const minutes = Math.ceil(dur / 60);
    const perMinute = Math.floor(max / voiceMinutes(""));
    await accountStub(c.env, acct).settle(ref, Math.min(max, minutes * perMinute));
    return twiml(c);
  });

  // Inbound SMS/MMS or WhatsApp from a verified number publishes to the topic bound to that endpoint (config.inbound_topic).
  const handleTwilioInbound = async (c: Context<Vars>, forceWhatsapp = false) => {
    const params = await twilioParams(c);
    const rawFrom = params.From ?? "";
    const isWhatsapp = forceWhatsapp || rawFrom.toLowerCase().startsWith("whatsapp:");
    const from = rawFrom.toLowerCase().startsWith("whatsapp:") ? rawFrom.slice(9) : rawFrom;
    const kind: "sms" | "whatsapp" = isWhatsapp ? "whatsapp" : "sms";
    const body = (params.Body ?? "").trim();
    if (/^(help|info)$/i.test(body)) {
      return twiml(c, "<Response><Message>SubEtha notifications. Manage at subetha.us/console. Reply STOP to opt out. Msg &amp; data rates may apply.</Message></Response>");
    }
    // The same number can be verified on several accounts; the oldest one with an inbound topic wins.
    const ep = await endpointQueries.verifiedPhoneInbox(c.env.DB).bind(kind, from).first<EndpointRecord>();
    if (!ep) return twiml(c);
    if (/^(stop|stopall|unsubscribe|cancel|end|quit)$/i.test(body)) {
      const affected = isWhatsapp
        ? await endpointQueries.whatsappTopics(c.env.DB).bind(from).all<{ topic: string }>()
        : await endpointQueries.smsVoiceTopics(c.env.DB).bind(from).all<{ topic: string }>();
      if (isWhatsapp) await endpointQueries.unverifyWhatsApp(c.env.DB).bind(from).run();
      else await endpointQueries.unverifySmsVoice(c.env.DB).bind(from).run();
      for (const r of affected.results) await syncTopicSubscriptions(c.env, r.topic);
      return twiml(c);
    }
    const ackMatch = /^ack\s+([0-9a-z]{26})$/i.exec(body);
    const cfg = JSON.parse(ep.config) as { inbound_topic?: string };
    if (ackMatch) {
      const ackTopics = isWhatsapp
        ? await endpointQueries.verifiedWhatsAppTopics(c.env.DB).bind(from).all<{ topic: string }>()
        : await endpointQueries.verifiedSmsVoiceTopics(c.env.DB).bind(from).all<{ topic: string }>();
      for (const r of ackTopics.results) await topicStub(c.env, r.topic).ack(ackMatch[1]!, kind);
      return twiml(c);
    }
    if (!cfg.inbound_topic) return twiml(c);
    // First image attachment becomes the message's attachment; other media types are dropped.
    const media = Number(params.NumMedia ?? 0) > 0 && c.env.FILES ? await fetchInboundMedia(c.env, params.MediaUrl0 ?? "").catch(() => null) : null;
    const rawSegs = Number(params.NumSegments);
    const segments = !isWhatsapp && !media
      ? Math.max(1, Math.min(20, Number.isFinite(rawSegs) && rawSegs >= 1 ? Math.ceil(rawSegs) : smsSegments(body)))
      : 1;
    const sku = isWhatsapp ? "inbound_whatsapp" : media ? "inbound_mms_us" : "inbound_sms_us";
    const price = actionPriceMicros(PRICES, sku, await accountTier(c.env, ep.account_id)) * segments;
    const charge = await accountStub(c.env, ep.account_id).charge(price, ledgerRef("insms", params.MessageSid), null, {}, true, `sku=${sku}`);
    if (!charge.ok) return twiml(c);
    emitMetric(c.env, { accountId: ep.account_id, event: isWhatsapp ? "inbound_whatsapp" : "inbound_sms", transport: kind, sku, revenueMicros: price, providerCostMicros: estimatedCostMicros(sku, segments), units: segments });
    const stored = media ? await storeAttachment(c.env, media) : null;
    const envelope = {
      topic: cfg.inbound_topic,
      message: truncateUtf8(body || (media ? `You received a file: ${media.name}` : ""), MAX_MESSAGE_BYTES),
      tags: [kind],
      ...(isWhatsapp ? { whatsapp_from: maskAddress("whatsapp", from) } : { sms_from: maskAddress("sms", from) }),
      ...(stored ? { attachment: stored.attachment } : {}),
    };
    let result;
    try {
      result = unwrap(await topicStub(c.env, cfg.inbound_topic).publish({
        envelope: envelope as never,
        caller: { accountId: ep.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
        autoCreateOwner: null, idempotencyKey: `${kind}:${params.MessageSid}`, bodyHash: params.MessageSid ?? "", dryRun: false,
        attachmentBytes: media?.bytes.length,
        route: { mode: "any", maxCost: null, deny: [kind], allow: null },
      }));
    } catch (e) {
      if (stored) await discardAttachment(c.env, stored.fileId);
      console.error("inbound twilio publish failed", e);
      return twiml(c);
    }
    if (stored) await recordAttachment(c.env, stored.fileId, media!, cfg.inbound_topic, result);
    return twiml(c);
  };
  app.post("/v1/hooks/twilio/sms", (c) => handleTwilioInbound(c, false));
  app.post("/v1/hooks/twilio/whatsapp", (c) => handleTwilioInbound(c, true));
}
