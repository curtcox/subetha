// Endpoints (verified destinations) and subscriptions: validation, verification codes, telephony prices,
// and keeping topics' subscription lists in step (see control.ts). PLAN §6, §9, §11.
import { slackQueries } from "./slack-routes.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { isTopic, ulid, type Transport } from "@subetha/sdk/protocol";
import { actionPriceMicros, skuForTransport } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountQueries, accountTier } from "./accounts.ts";
import { callerOf } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { managedBy } from "./durable/topic/profile.ts";
import { ApiError } from "./errors.ts";
import { EMAIL_RE, sendEmail } from "./delivery/email.ts";
import { discordUrlProblem, maskDiscordUrl } from "./delivery/discord.ts";
import { TELEGRAM_ADDR_RE } from "./delivery/telegram.ts";
import { MATRIX_ROOM_RE } from "./delivery/matrix.ts";
import { isValidMqttTopic } from "./delivery/mqtt.ts";
import { MESHTASTIC_ADDR_RE } from "./delivery/meshtastic.ts";
import { isChatFormat, maskChatUrl } from "./delivery/chat-webhooks.ts";
import { makeCall, sendSms, sendWhatsApp, voiceTwiml } from "./delivery/twilio.ts";
import { DEST_PRICES_KEY, destUnitPrice, INTL_COUNTRIES, phoneCountry, type DestinationPrices } from "./delivery/destinations.ts";
import type { Env, Principal, QueuedSubscription, SubscriptionFilter } from "./types.ts";
import { checkTelephonyCircuit } from "./cron.ts";
import { dropEndpointCredential } from "./as-me.ts";
import { ledgerRef } from "./ledger-refs.ts";


export const VERIFY_TTL_MS = 30 * 60_000;
const MAX_PENDING_VERIFICATIONS = 5;
export const NEEDS_CODE: Transport[] = ["email", "sms", "voice", "whatsapp"];
export const CREATABLE: Transport[] = ["email", "sms", "voice", "whatsapp", "webhook", "discord", "telegram", "matrix", "mqtt", "webpush", "apns", "fcm", "lxmf", "meshtastic", "topic"];

export interface EndpointRecord { id: string; account_id: string; kind: Transport; address: string; config: string; verify_code_hash: string | null; verify_attempts: number; verified_at: number | null; created_at: number; owner_device?: string | null }

/** Webhooks must name a public host by DNS name, never the relay itself or an IP literal. */
export function assertPublicWebhook(address: string, baseUrl: string) {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    throw new ApiError("bad_request", "invalid webhook URL");
  }
  const own = new URL(baseUrl).hostname.toLowerCase();
  const ipLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
  const internal = host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".arpa");
  if (ipLiteral || host === own || host === "subetha.us" || host.endsWith(".subetha.us") || internal || !host.includes(".")) {
    throw new ApiError("bad_request", "webhooks must use a public DNS name (no IP literals, localhost, internal hosts, or the relay itself)");
  }
}

export function validateAddress(kind: Transport, address: unknown): string {
  if (typeof address !== "string" || !address) throw new ApiError("bad_request", "address is required");
  const normalized = kind === "whatsapp" && address.toLowerCase().startsWith("whatsapp:")
    ? address.slice(9)
    : kind === "meshtastic" ? address.toLowerCase()
    : address;
  if (kind === "discord") {
    const problem = discordUrlProblem(normalized);
    if (problem) throw new ApiError("bad_request", problem);
    return normalized;
  }
  const ok =
    kind === "email" ? EMAIL_RE.test(normalized) :
    kind === "sms" || kind === "voice" || kind === "whatsapp" ? phoneCountry(normalized) !== null :
    kind === "webhook" ? /^https:\/\/[^\s/]+(\/\S*)?$/.test(normalized) :
    kind === "telegram" ? TELEGRAM_ADDR_RE.test(normalized) :
    kind === "matrix" ? MATRIX_ROOM_RE.test(normalized) :
    kind === "mqtt" ? isValidMqttTopic(normalized) :
    kind === "webpush" ? (() => { try { const s = JSON.parse(normalized); return /^https:\/\//.test(s.endpoint) && typeof s.keys?.p256dh === "string" && typeof s.keys?.auth === "string"; } catch { return false; } })() :
    kind === "apns" ? /^[0-9a-f]{64,200}$/i.test(normalized) :
    kind === "fcm" ? /^[\w:.-]{20,4096}$/.test(normalized) :
    kind === "lxmf" ? /^[0-9a-f]{32}$/i.test(normalized) :
    kind === "meshtastic" ? MESHTASTIC_ADDR_RE.test(normalized) :
    kind === "topic" ? isTopic(normalized) :
    false;
  if (!ok) throw new ApiError("bad_request", kind === "sms" || kind === "voice" || kind === "whatsapp" ? `unsupported phone number: use E.164 (+…) for the US or one of ${Object.keys(INTL_COUNTRIES).join(", ")}; premium-rate and non-geographic numbers are not served` : `invalid ${kind} address`);
  return normalized;
}

export const maskAddress = (kind: string, a: string) =>
  kind === "email" ? a.replace(/^(.).*(@.*)$/, "$1…$2")
  : kind === "sms" || kind === "voice" || kind === "whatsapp" ? a.slice(0, 2) + "…" + a.slice(-4)
  : kind === "discord" ? maskDiscordUrl(a)
  : kind === "webpush" ? "(browser)"
  : a.length > 40 ? a.slice(0, 37) + "…" : a;

/** A forward target (ROUTING_PLAN.md §4): an existing topic of the account's own, and its own to manage. */
export async function requireForwardTarget(env: Env, accountId: string, topic: string): Promise<void> {
  const meta = await topicStub(env, topic).getMeta();
  if (!meta || meta.owner !== accountId) throw new ApiError("bad_request", "a topic endpoint's address must be an existing topic of yours (create it first)");
  const manager = managedBy(meta.policy);
  if (manager) throw new ApiError("bad_request", `a topic endpoint can't forward to ${manager.what}`);
}

/** May this account subscribe its endpoints to the topic? It must exist and be the account's to route. */
export async function requireSubscribableTopic(env: Env, accountId: string, topic: string): Promise<void> {
  const meta = await topicStub(env, topic).getMeta();
  if (!meta) throw new ApiError("not_found", `no such topic: ${topic}`);
  // The paying owner decides, unless what manages the topic names someone else.
  const router = managedBy(meta.policy)?.routedBy?.(meta.policy);
  if (router) {
    if (router.account !== accountId) throw new ApiError("forbidden", router.refusal);
  } else if (meta.owner !== accountId) throw new ApiError("forbidden", "only the topic owner can add endpoint subscriptions (the owner pays for delivery)");
}

/**
 * What a phone number's owner agrees to by entering its code, shown wherever one can be entered
 * (A2P 10DLC). The same words as docs/legal/aup.md, which a test compares.
 */
export const PHONE_CONSENT = "By entering this code, you agree to receive automated notification texts and calls from SubEtha for the topics you've subscribed to. Message frequency varies. Msg & data rates may apply. Reply STOP to opt out, HELP for help. See subetha.us/terms and subetha.us/privacy.";

export function publicEndpoint(e: EndpointRecord) {
  const cfg = JSON.parse(e.config || "{}") as { name?: string; inbound_topic?: string; credential_id?: string; format?: string; secret?: unknown; mode?: string; target?: unknown; homeserver?: string; qos?: number; retain?: boolean };
  return {
    id: e.id, kind: e.kind, address: cfg.format === "cronly" ? "https://cronly.org/hook/…" : isChatFormat(cfg.format) ? maskChatUrl(e.address) : maskAddress(e.kind, e.address), verified: !!e.verified_at, created_at: e.created_at,
    ...(!e.verified_at && (e.kind === "sms" || e.kind === "voice") ? { consent: PHONE_CONSENT } : {}),
    ...(isChatFormat(cfg.format) || cfg.format === "cronly" ? { format: cfg.format } : {}),
    ...(cfg.format === "as_me" || cfg.format === "app" ? { format: cfg.format, mode: cfg.mode, target: cfg.target } : {}),
    ...(cfg.format === "mcp_events" ? { format: cfg.format } : {}),
    ...(cfg.name ? { name: cfg.name } : {}),
    ...(cfg.inbound_topic ? { inbound_topic: cfg.inbound_topic } : {}),
    ...(cfg.credential_id ? { credential_id: cfg.credential_id } : {}),
    ...(cfg.homeserver ? { homeserver: cfg.homeserver } : {}),
    ...(e.kind === "mqtt" && cfg.qos !== undefined ? { qos: cfg.qos } : {}),
    ...(e.kind === "mqtt" && cfg.retain !== undefined ? { retain: cfg.retain } : {}),
    // A devicebasedauth.org device's own Web Push endpoint (subetha:notify).
    ...(e.owner_device ? { owner_device: e.owner_device } : {}),
  };
}

async function loadDestPrices(env: Env): Promise<DestinationPrices | null> {
  return env.CACHE.get<DestinationPrices>(DEST_PRICES_KEY, "json");
}

/** Accounts' opt-in countries outside the US (PLAN §8). */
export const optedCountries = (json: string | null | undefined): string[] => (json ? (JSON.parse(json) as string[]) : []);

/**
 * Price (µ$, standard tier) of one SMS segment or call minute to `address`, after checking that the
 * destination is served: US numbers use the static SKU; other countries must be opted into by the
 * account and have a current live price.
 */
export async function telephonyUnitPrice(env: Env, accountId: string, kind: "sms" | "voice" | "whatsapp", address: string): Promise<number> {
  const country = phoneCountry(address);
  if (!country) throw new ApiError("bad_request", "unsupported phone number");
  const tier = await accountTier(env, accountId);
  if (country !== "US") {
    const row = await accountQueries.telephonyCountries(env.DB).bind(accountId).first<{ telephony_countries: string | null }>();
    if (!optedCountries(row?.telephony_countries).includes(country)) {
      throw new ApiError("forbidden", `${INTL_COUNTRIES[country]!.name} (${country}) isn't enabled for this account; add it to telephony_countries with PATCH /v1/account`);
    }
  }
  if (kind === "whatsapp") return actionPriceMicros(PRICES, "deliver_whatsapp", tier);
  if (country === "US") return actionPriceMicros(PRICES, skuForTransport(PRICES, kind)!, tier);
  const p = destUnitPrice(await loadDestPrices(env), kind, country, tier);
  if (p === null) throw new ApiError("provider_unavailable", `no current ${kind} price for ${country}; try again later`);
  return p;
}

const VERIFY_SEND_INTERVAL_MS = 3_600_000;

/**
 * Claims this hour's verification send for a destination. One conditional upsert, so concurrent
 * requests (from any account) can't both win. Returns the claim's timestamp, or null if a code
 * went to the destination within the hour.
 */
export async function claimVerifySend(env: Env, dest: string, now = Date.now()): Promise<number | null> {
  const r = await env.DB.prepare(
    "INSERT INTO verify_sends (dest, sent_at) VALUES (?, ?) ON CONFLICT(dest) DO UPDATE SET sent_at = excluded.sent_at WHERE verify_sends.sent_at <= ?",
  ).bind(dest, now, now - VERIFY_SEND_INTERVAL_MS).run();
  return r.meta.changes === 1 ? now : null;
}

/** Gives a claim back when nothing was sent (the account couldn't pay). */
async function releaseVerifySend(env: Env, dest: string, sentAt: number) {
  await env.DB.prepare("DELETE FROM verify_sends WHERE dest = ? AND sent_at = ?").bind(dest, sentAt).run();
}

export async function sendCode(env: Env, e: EndpointRecord, code: string, p: Principal) {
  const telephony = e.kind === "sms" || e.kind === "voice" || e.kind === "whatsapp";
  // One code per destination per hour, and a few pending verifications per account per day:
  // verification sends go to unverified numbers/addresses, so they're the abuse surface.
  const pending = await endpointQueries.countPendingVerifications(env.DB).bind(e.account_id, Date.now() - 86_400_000).first<{ n: number }>();
  if ((pending?.n ?? 0) > MAX_PENDING_VERIFICATIONS) throw new ApiError("rate_limited", "too many unverified endpoints in the last day");
  if (telephony && (await checkTelephonyCircuit(env, e.account_id))) throw new ApiError("provider_unavailable", "SMS, WhatsApp, and voice are temporarily paused");
  const dest = `${e.kind}:${e.address.toLowerCase()}`;
  const sentAt = await claimVerifySend(env, dest);
  if (sentAt === null) throw new ApiError("rate_limited", "a code was sent to this destination recently; try again in an hour");
  // The verification message costs the same as a delivery and is reserved before sending; SMS,
  // WhatsApp, and calls count toward the new-funds telephony hold. Settlement happens only after
  // the provider accepts the send so failed/unconfigured providers never charge the user.
  const sku = skuForTransport(PRICES, e.kind) ?? `deliver_${e.kind}`;
  const price = e.kind === "sms" || e.kind === "voice" || e.kind === "whatsapp"
    ? await telephonyUnitPrice(env, e.account_id, e.kind, e.address)
    : actionPriceMicros(PRICES, sku, await accountTier(env, e.account_id));
  const ref = ledgerRef("verify", e.id, ulid());
  const account = accountStub(env, e.account_id);
  const caller = callerOf(p);
  const caps = { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total };
  const r = await account.reserve(price, ref, caller.tokenId, caps, telephony ? "telephony" : null, `sku=${sku}`);
  if (!r.ok) {
    await releaseVerifySend(env, dest, sentAt);
    if (r.code === "insufficient_balance") throw new ApiError("insufficient_balance", "balance can't cover the verification message", { shortfall_usd_micros: r.shortfall, required_microdollars: price });
    if (r.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
    throw new ApiError("spend_cap_exceeded", "SMS/WhatsApp/voice spend is limited for new funds or spend cap reached; try again later or use email", { cap: r.cap });
  }
  const text = `Your SubEtha verification code is ${code}. If you didn't request this, ignore it.`;
  try {
    if (e.kind === "email") await sendEmail(env, { to: e.address, subject: `SubEtha verification code ${code}`, text });
    else if (e.kind === "sms") await sendSms(env, e.address, text);
    else if (e.kind === "whatsapp") await sendWhatsApp(env, e.address, text);
    else await makeCall(env, e.address, voiceTwiml(`Your SubEtha verification code is ${code.split("").join(", ")}. Again: ${code.split("").join(", ")}.`, null));
  } catch (err) {
    await account.release(ref).catch(() => {});
    await releaseVerifySend(env, dest, sentAt).catch(() => {});
    throw err;
  }
  await account.settle(ref, price);
}

/** Push the topic's current verified subscriptions into its Durable Object. */
export async function syncTopicSubscriptions(env: Env, topic: string) {
  const { results } = await endpointQueries.activeTopicSubscriptions(env.DB).bind(topic).all<{ id: string; filter: string; after_s: number; min_priority: number | null; endpoint_id: string; kind: Transport; address: string; account_id: string; telephony_countries: string | null }>();
  const owner = results.length ? (await topicStub(env, topic).getMeta())?.owner : undefined;
  const subs: QueuedSubscription[] = [];
  for (const r of results) {
    // Numbers outside the US deliver only while the owner keeps their country enabled.
    const isPhone = r.kind === "sms" || r.kind === "voice" || r.kind === "whatsapp";
    const country = isPhone ? phoneCountry(r.address) : null;
    if (isPhone && (!country || (country !== "US" && !optedCountries(r.telephony_countries).includes(country)))) continue;
    subs.push({
      id: r.id, transport: r.kind, endpoint: r.endpoint_id, address: r.kind === "webpush" ? undefined : r.address,
      filter: JSON.parse(r.filter) as SubscriptionFilter, after_s: r.after_s || undefined, min_priority: r.min_priority ?? undefined,
      ...((r.kind === "sms" || r.kind === "voice") && country && country !== "US" ? { country } : {}),
      // A chat member's own endpoints on their inbox: phone transports are theirs to pay (spec/chat.md §8.3).
      ...(isPhone && owner && r.account_id !== owner ? { payer: r.account_id } : {}),
    });
  }
  await topicStub(env, topic).setSubscriptions(subs);
}

/** Re-plans every topic that delivers to one of `accountId`'s endpoints (after a freeze/unfreeze). */
export async function syncAccountEndpoints(env: Env, accountId: string) {
  const { results } = await endpointQueries.topicsForAccount(env.DB).bind(accountId).all<{ topic: string }>();
  for (const r of results) await syncTopicSubscriptions(env, r.topic);
}

export async function topicsForEndpoint(env: Env, endpointId: string): Promise<string[]> {
  const { results } = await endpointQueries.subscriptionTopicsByEndpoint(env.DB).bind(endpointId).all<{ topic: string }>();
  return results.map((r) => r.topic);
}

/** Deletes an endpoint of the account with its subscriptions, and re-plans the topics it was on. */
export async function removeEndpoint(env: Env, accountId: string, id: string): Promise<boolean> {
  if (!(await endpointQueries.ownedExists(env.DB).bind(id, accountId).first())) return false;
  const topics = await topicsForEndpoint(env, id);
  // Subscriptions reference the endpoint, so they go first (one batch is one transaction).
  await env.DB.batch([
    endpointQueries.deleteSubscriptionsByEndpoint(env.DB).bind(id),
    slackQueries.unbindEndpoint(env.DB).bind(id, accountId),
    endpointQueries.deleteOwned(env.DB).bind(id, accountId),
  ]);
  for (const t of topics) await syncTopicSubscriptions(env, t);
  await dropEndpointCredential(env, id);
  return true;
}

/** Queries on verify_sends used outside this module. */
export const verifySendQueries = {
  deleteBefore: (db: D1Database) => db.prepare("DELETE FROM verify_sends WHERE sent_at < ?"),
};
