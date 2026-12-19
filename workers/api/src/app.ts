import { domainProof } from "./domain-proof.ts";
import { audienceSetup } from "./audience-setup.ts";
import { summaryCredentialIds } from "./summary-credentials.ts";
// HTTP API: ntfy-compatible publish/subscribe plus the /v1 control plane (spec §8, PLAN §7).
import { refuseSensitiveToAgents, runForAgent } from "./agent-traffic";
import { deleteMessageAttachments, discardAttachment, recordAttachment, storeAttachment } from "./attachments.ts";
import { bindUploads, parseRange, servesInline, thumbnail } from "./chat/media.ts";
import { parseChatTopic } from "@subetha/sdk/chat";
import { isWorkspace, registerChatRoutes } from "./chat/routes.ts";
import { registerJoinRoutes } from "./chat/join.ts";
import { registerChatLinkRoutes } from "./chat/links.ts";
import { registerChatBridgeRoutes } from "./chat/bridges.ts";
import { registerCommandRoutes } from "./chat/commands.ts";
import { registerIntegrationRoutes } from "./chat/integrations.ts";
import { registerCrossSearchRoute, registerHistoryRoutes } from "./chat/history.ts";
import { registerPersonalFeedRoutes } from "./chat/personal-feeds.ts";
import { registerE2eeRoutes } from "./chat/e2ee.ts";
import { Hono, type Context } from "hono";
import { canonicalize, COVERED_REQUEST_HEADERS, isTopic, validateEnvelope, ulid, type Envelope, type Json } from "@subetha/sdk/protocol";
import { actionPriceMicros, tierFor, type PriceTable } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import { accountTier, accountTransportsOf, audit, autoCreateOwnerFor, createAccount, flushAccountTopicLeases, getAccount, invalidateAccount, recomputeAccountTopups12mo, recordTopic, syncAccountPaused, syncAccountTier, syncAccountTopics, validateHandle, validatePolicy } from "./accounts.ts";
import { actorOf, authenticate, callerOf, invalidateToken, isPublishableScope, newTokenSecret, requireAccount, requireAdmin, requireTopics, scopeAllows, validateScopes, validateTransports } from "./auth.ts";
import { EMAIL_RE } from "./delivery/email.ts";
import { sha256Hex, timingSafeEqual } from "./crypto.ts";
import { parseCidr } from "./ip.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub, type SubscribeParams } from "./durable/topic.ts";
import { ApiError, reviveError, unwrap } from "./errors.ts";
import { isBareName, parseFilter, parseHeaderPublish, parseJsonPublish, parseTopicPath, type ParsedPublish } from "./ntfy.ts";
import "./clerk.ts";
import { getSignInProvider } from "./signin-provider.ts";
import { devFund, payerOf, topupUrl } from "./tally.ts";
import type { Env, Principal, TopicMeta, TopicPolicy } from "./types.ts";
import { registerControlRoutes, syncAccountEndpoints, syncTopicSubscriptions } from "./control.ts";
import { registerIngestRoutes } from "./ingest.ts";
import { DEST_PRICES_KEY, INTL_COUNTRIES, parseCountries, type DestinationPrices } from "./delivery/destinations.ts";
import { mcpInternalSecret, mcpChallenge, registerMcp, takeMcpPrincipal } from "./mcp.ts";
import { registerConnectorRoutes } from "./connector.ts";
import { registerPaymentRoutes } from "./payments.ts";
import { meterApiRequest, registerKeyRoutes } from "./keys.ts";
import { DEVICE_POLICY_FIELDS, registerDbaRoutes, requireDbaGrant } from "./dba.ts";
import { registerSiteEventRoutes, stageSiteEvent } from "./site-event-producer.ts";
import { registerLeakedKeyRoutes } from "./leaked-keys.ts";
import { registerTransformRoutes } from "./transforms.ts";
import { nameOwner, registerNameRoutes } from "./names.ts";
import { deleteTopic } from "./topic-admin.ts";
import { RESERVED_NAMES } from "./reserved-names.ts";
import { registerAsMeRoutes } from "./as-me.ts";
import { registerGuardedVoiceRoutes } from "./guarded-voice.ts";
import { isGuardedVoiceEnabled } from "./guarded-voice-creds.ts";
import { runTransform } from "./transform-run.ts";
import { registerAskRoute } from "./topic-ask.ts";
import { registerDbaSigninRoutes } from "./dba-signin.ts";
import { registerClerkLinkRoutes } from "./clerk-link.ts";
import { registerExportRoutes } from "./export.ts";
import { leasePublishes, USAGE_LABELS } from "./usage.ts";
import { streamTopics, type StreamFormat } from "./stream.ts";
import { CIRCUIT_KEY, RELAY_CIRCUIT_KEY, checkRelayCircuit, checkTelephonyCircuit, clearRelayCircuit, tripAccountTelephonyCircuit, tripRelayCircuit } from "./cron.ts";
import { emitMetric } from "./telemetry.ts";
import { siteEventJwksResponse } from "./site-events.ts";

const PRICES = prices as unknown as PriceTable;
type C = Context<{ Bindings: Env; Variables: { principal: Principal } }>;

export const app = new Hono<{ Bindings: Env; Variables: { principal: Principal } }>();

app.onError((err, c) => {
  let e: unknown = err;
  try {
    reviveError(err);
  } catch (revived) {
    e = revived;
  }
  // Balance refusals name where to add credit (DBA spec/conventions.md, J8).
  if (e instanceof ApiError && e.status === 402 && !e.extra.links) e = new ApiError(e.code, e.message, { ...e.extra, links: { deposit: `${c.env.BASE_URL || "https://subetha.us"}/console/#tab=billing` } });
  if (e instanceof ApiError) {
    const headers: Record<string, string> = e.code === "rate_limited" ? { "retry-after": String(typeof e.extra.retry_after_s === "number" ? e.extra.retry_after_s : 60) } : {};
    // MCP clients discover the authorization server from this challenge (RFC 9728), and
    // error="invalid_token" tells an OAuth client to refresh or sign in again.
    const url = new URL(c.req.url);
    if (e.code === "unauthorized" && url.pathname === "/mcp") headers["www-authenticate"] = mcpChallenge(url.origin, c.req.header("authorization") ? "invalid_token" : undefined);
    return e.toResponse(headers);
  }
  console.error(e);
  return new ApiError("internal").toResponse();
});

/**
 * Request headers web pages may send cross-origin. Fetch's "*" never covers Authorization, so the
 * list is explicit: credentials (API tokens, DBA credentials and their DPoP proofs, as sent by the
 * devicebasedauth.org frame), device request signatures, and every content or routing header the
 * relay reads (the same set a device signature must cover).
 */
export const CORS_ALLOW_HEADERS = [...new Set([
  "authorization", "dpop", "dba-confirmation", "accept", "last-event-id", "if-none-match",
  "x-device-id", "x-device-time", "x-device-nonce", "x-device-signature", "x-device-signed-headers",
  ...COVERED_REQUEST_HEADERS,
])].join(", ");
/** Response headers cross-origin pages (and the devicebasedauth.org frame) may read. */
export const CORS_EXPOSE_HEADERS = "X-Cost-Microdollars, X-Balance-Microdollars, x-cost-micros, x-message-id, x-duplicate, retry-after, dpop-nonce, www-authenticate";

app.use("*", async (c, next) => {
  // CORS: the API is used from web pages with publishable tokens and through the
  // devicebasedauth.org frame (which signs requests with DBA credentials).
  // Azure Event Grid's webhook handshake is an OPTIONS too; its route answers it (ingest.ts).
  if (c.req.method === "OPTIONS" && !(c.req.header("webhook-request-origin") && c.req.path.startsWith("/v1/ingest/azure/"))) {
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": c.req.header("origin") ?? "*",
        "access-control-allow-methods": "GET, PUT, POST, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": CORS_ALLOW_HEADERS,
        "access-control-max-age": "86400",
        vary: "origin",
      },
    });
  }
  await next();
  if (c.res.status === 101) return;
  try {
    c.res.headers.set("access-control-allow-origin", c.req.header("origin") ?? "*");
  } catch {
    // Responses proxied from Durable Objects have immutable headers.
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set("access-control-allow-origin", c.req.header("origin") ?? "*");
  }
  if (c.req.header("origin") && !/(^|,)\s*origin\s*(,|$)/i.test(c.res.headers.get("vary") ?? "")) c.res.headers.append("vary", "origin");
  c.res.headers.set("access-control-expose-headers", CORS_EXPOSE_HEADERS);
});

// Sensitive routes stay with the person, never an agent browser (DBA B17 VX13; agent-traffic.ts).
app.use("*", async (c, next) => {
  refuseSensitiveToAgents(c.req.raw);
  await runForAgent(c.req.raw, () => next());
});

// Device-signed requests must be verified before anything consumes the body.
// Internal MCP sub-requests reuse the outer request's verified principal without re-verifying nonces.
app.use("*", async (c, next) => {
  if (c.req.header("x-subetha-mcp-internal") === mcpInternalSecret()) {
    const p = takeMcpPrincipal(c.req.header("x-subetha-mcp-req") ?? null);
    if (p) c.set("principal", p);
  } else if (c.req.header("x-device-id")) {
    c.set("principal", await authenticate(c.req.raw, c.env));
  }
  await next();
});

// Rate limits (PLAN §9): per identity for authenticated callers, per IP for anonymous ones.
// Provider hooks are exempt (they're signature-checked and must not be dropped), and so are static
// assets and public sign-in configuration: one console page load is a dozen files,
// and serving one touches no DO, D1, or provider
// (a 429 would cost the same Worker invocation).
app.use("*", async (c, next) => {
  if (c.req.header("x-subetha-mcp-internal") === mcpInternalSecret()) return next();
  const path = new URL(c.req.url).pathname;
  if (path.startsWith("/v1/hooks/") || path === "/v1/health" || path === "/v1/status" || path === "/v1/config") return next();
  if (isAssetRequest(c.req.method, path)) return next();
  // The dev bootstrap only exists locally behind its secret; test suites make many accounts at once.
  if (path === "/v1/dev/bootstrap" && c.env.ENVIRONMENT === "local") return next();
  // devicebasedauth.org's link checks carry its own JWT, and Google Pub/Sub pushes Google's OIDC
  // token, neither a credential for this site (dba.ts, ingest-google.ts).
  if (path === "/v1/dba/link-status" || path.startsWith("/v1/ingest/google/")) {
    const { success } = c.env.RL_ANON ? await c.env.RL_ANON.limit({ key: `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}` }) : { success: true };
    if (!success) throw new ApiError("rate_limited", "too many requests");
    return next();
  }
  const p = await principal(c);
  const limiter = p.kind === "anonymous" ? c.env.RL_ANON : c.env.RL_AUTH;
  if (limiter) {
    const key = p.kind === "anonymous" ? `ip:${c.req.header("cf-connecting-ip") ?? "unknown"}` : p.kind === "token" ? `tok:${p.tokenId}` : p.kind === "device" ? `dev:${p.deviceId}` : `user:${p.clerkId}`;
    const { success } = await limiter.limit({ key });
    if (!success) throw new ApiError("rate_limited", "too many requests");
  }
  await next();
});

/** A SubEtha Chat route (not a file under /chat/assets/), served by the app's index page. */
export function isChatPage(path: string): boolean {
  return path === "/chat" || (path.startsWith("/chat/") && !path.startsWith("/chat/assets/") && !/\.[A-Za-z0-9]+$/.test(path));
}

/** Immutable versioned browser SDK bundle path (`/sdk/vX.Y.Z/sdk.js` or `edge.js`; PRINCIPLES.md §8.3.2). */
export const isImmutableSdkPath = (path: string) => /^\/sdk\/v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?\/(?:sdk|edge)\.js$/.test(path);

/**
 * The docs manifest and search index (`/docs/manifest*.json`, `/docs/search-index*.json`), which
 * devicebasedauth.org's, hashbin.org's and cronly.org's docs read cross-origin (dba-docs/1, DX6).
 */
export const isDocsIndexPath = (path: string) => /^\/docs\/(?:manifest|search-index)(?:-[a-z0-9-]+)?\.json$/.test(path);

/** A GET the catch-all route hands to the static assets (site, docs, console, sdk.js). */
export function isAssetRequest(method: string, path: string): boolean {
  if (method !== "GET") return false;
  // Invite links (/join/@ws/<code>) look the invite up, so they're rate-limited like the API.
  if (path.startsWith("/v1/") || path.startsWith("/file/") || path.startsWith("/.well-known/") || path.startsWith("/join/") || path === "/chat-link" || path.startsWith("/chat-link/") || path === "/chat-bridge" || path.startsWith("/chat-bridge/") || path === "/mcp") return false;
  // "/status" has the form of a global topic name, but the site's own pages are reserved names.
  try { const tp = parseTopicPath(path); return tp === null || (isBareName(tp) && RESERVED_NAMES.has(tp.topics[0]!)); } catch { return false; }
}

const principal = async (c: C) => {
  let p = c.get("principal");
  if (!p) {
    p = await authenticate(c.req.raw, c.env);
    c.set("principal", p);
  }
  return p;
};

app.get("/v1/health", (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT, time: Math.floor(Date.now() / 1000) }));
app.get("/v1/prices", (c) => c.json({
  ...PRICES,
  operator: c.env.OPERATOR_NAME?.trim() || PRICES.operator,
  platform: c.env.PLATFORM_NAME?.trim() || PRICES.platform,
}));
// Today's per-country SMS/voice prices outside the US (refreshed daily from Twilio; PLAN §8, rule 5).
app.get("/v1/prices/destinations", async (c) => {
  const t = await c.env.CACHE.get<DestinationPrices>(DEST_PRICES_KEY, "json");
  const countries = Object.fromEntries(Object.entries(INTL_COUNTRIES).map(([iso, info]) => {
    const p = t?.countries[iso];
    return [iso, { name: info.name, calling_code: `+${info.code}`, sms_usd_micros: p?.sms ?? null, voice_usd_micros_per_minute: p?.voice ?? null }];
  }));
  return c.json({ updated_at: t ? Math.floor(t.updated_at / 1000) : null, countries });
});

// Status page data: component health and which transports are configured.
app.get("/v1/status", async (c) => {
  const timed = async (fn: () => Promise<unknown>) => {
    const t = Date.now();
    try { await fn(); return { ok: true, ms: Date.now() - t }; } catch (e) { return { ok: false, error: String((e as Error).message ?? e) }; }
  };
  const e = c.env;
  const [d1, kv, circuit, relayCircuit] = await Promise.all([
    timed(() => e.DB.prepare("SELECT 1").first()),
    timed(() => e.CACHE.get("status:probe")),
    e.CACHE.get(CIRCUIT_KEY),
    e.CACHE.get(RELAY_CIRCUIT_KEY),
  ]);
  const transports = {
    ws: true, sse: true, poll: true, mcp: true,
    webhook: !!e.DELIVERY,
    webpush: !!(e.DELIVERY && e.VAPID_PRIVATE_KEY),
    fcm: !!(e.DELIVERY && e.FCM_SERVICE_ACCOUNT),
    apns: !!(e.DELIVERY && e.APNS_KEY_P8),
    email: !!(e.DELIVERY && (e.EMAIL || e.SES_ACCESS_KEY_ID)),
    slack: !!(e.DELIVERY && e.SLACK_CLIENT_ID),
    discord: !!e.DELIVERY,
    telegram: !!(e.DELIVERY && e.TELEGRAM_BOT_TOKEN),
    matrix: !!(e.DELIVERY && e.MATRIX_HOMESERVER_URL && e.MATRIX_ACCESS_TOKEN),
    mqtt: !!(e.DELIVERY && e.MQTT_GATEWAY_URL),
    sms: !!(e.DELIVERY && e.TWILIO_ACCOUNT_SID) && !circuit,
    voice: !!(e.DELIVERY && e.TWILIO_ACCOUNT_SID) && !circuit,
    whatsapp: !!(e.DELIVERY && e.TWILIO_ACCOUNT_SID && e.TWILIO_WHATSAPP_FROM) && !circuit,
    guarded_voice: isGuardedVoiceEnabled(e) && !circuit,
    lxmf: !!(e.DELIVERY && e.LXMF_GATEWAY_URL),
    meshtastic: !!(e.DELIVERY && e.MESHTASTIC_GATEWAY_URL),
  };
  // `transports` says what works with the operator's own credentials. These also work with an
  // account's: a BYO APNs key or Firebase service account (POST /v1/push/credentials), or a
  // Telegram bot token or Matrix homeserver and token on the endpoint.
  const byo_transports = { apns: !!e.DELIVERY, fcm: !!e.DELIVERY, telegram: !!e.DELIVERY, matrix: !!e.DELIVERY };
  const ok = d1.ok && kv.ok;
  return c.json({ ok, environment: e.ENVIRONMENT, components: { d1, kv, queue: { ok: !!e.DELIVERY }, attachments: { ok: !!e.FILES } }, transports, byo_transports, telephony_circuit: circuit ?? null, relay_circuit: relayCircuit ?? null, time: Math.floor(Date.now() / 1000) }, ok ? 200 : 503);
});
// `telephony` says which Twilio transports this deployment can send at all (credentials and a
// sending number configured), so an app never promises a text or call that would be refused.
app.get("/v1/config", (c) => {
  const twilio = !!(c.env.TWILIO_ACCOUNT_SID && c.env.TWILIO_AUTH_TOKEN);
  return c.json({
    environment: c.env.ENVIRONMENT, clerk_publishable_key: c.env.CLERK_PUBLISHABLE_KEY ?? null, clerk_signup_mode: c.env.CLERK_SIGNUP_MODE ?? null, vapid_public_key: c.env.VAPID_PUBLIC_KEY ?? null,
    telephony: { sms: twilio && !!c.env.TWILIO_FROM, voice: twilio && !!c.env.TWILIO_FROM, whatsapp: twilio && !!c.env.TWILIO_WHATSAPP_FROM, guarded_voice: isGuardedVoiceEnabled(c.env) },
  });
});

// ---------------- accounts ----------------
// The account's handle, and nothing else, for any caller that acts for the account: API tokens of
// any scope, signed-in users, enrolled devices, and devicebasedauth.org devices holding any
// subetha action (a static web app needs the handle to name its topics, "@<handle>/<ns>_<name>").
// Metered as one api_request (PLAN §8 rule 0).
app.get("/v1/whoami", async (c) => {
  const p = await principal(c);
  const id = requireAccount(p);
  if (p.kind === "device" && p.dba && !p.dba.holdsAny(["publish", "subscribe", "notify"])) {
    throw new ApiError("forbidden", "this devicebasedauth.org credential holds no subetha action (publish, subscribe or notify)");
  }
  const price = await meterApiRequest(c.env, id, p, "whoami");
  const acct = await getAccount(c.env, id);
  return c.json({ handle: acct?.handle ?? null }, 200, { "x-cost-micros": String(price), "cache-control": "no-store" });
});

app.get("/v1/account", async (c) => {
  const id = requireAdmin(await principal(c));
  const acct = await getAccount(c.env, id);
  if (!acct) throw new ApiError("not_found");
  const [bal, telephonyCircuit] = await Promise.all([accountStub(c.env, id).balance(), checkTelephonyCircuit(c.env, id)]);
  await unfreezeIfFunded(c.env, id, bal.available);
  const transports = accountTransportsOf(acct);
  const linked = await c.env.DB.prepare("SELECT 1 FROM dba_links WHERE account_id = ?").bind(id).first();
  // Tiers follow the payer's top-ups in tally (T13); refreshed here and nightly.
  const { topups12mo } = await recomputeAccountTopups12mo(c.env, id).catch(() => ({ topups12mo: acct.topups_12mo_micros }));
  return c.json({ id: acct.id, handle: acct.handle, email: acct.email, tier: tierFor(PRICES, topups12mo), balance_usd_micros: bal.available, reserved_usd_micros: bal.reserved, daily_cap_micros: acct.daily_cap_micros, monthly_cap_micros: acct.monthly_cap_micros ?? null, allow_transports: transports.allow, deny_transports: transports.deny, oauth_daily_cap_micros: acct.oauth_daily_cap_micros ?? null, mcp_confirm_above_micros: acct.mcp_confirm_above_micros ?? null, telephony_countries: JSON.parse(acct.telephony_countries ?? "[]") as string[], telephony_circuit: telephonyCircuit, topup_url: topupUrl(c.env), dba_linked: !!linked, pre_tally_balance_usd_micros: await accountStub(c.env, id).preTally(), paused: !!acct.paused, created_at: acct.created_at });
});

app.post("/v1/account", async (c) => {
  const p = await principal(c);
  if (p.kind !== "user") throw new ApiError("unauthorized", "sign in with Clerk to create an account");
  if (p.orgId && !p.orgAdmin) throw new ApiError("forbidden", "organization admin role required");
  if (p.accountId) throw new ApiError("conflict", "account already exists");
  const body = (await c.req.json().catch(() => ({}))) as { handle?: string; email?: string };
  const handle = body.handle === undefined ? null : validateHandle(body.handle);
  if (body.email !== undefined && body.email !== null && (typeof body.email !== "string" || !EMAIL_RE.test(body.email))) {
    throw new ApiError("bad_request", "invalid email address");
  }
  const acct = await createAccount(c.env, { handle, clerkId: p.clerkId, email: body.email ?? null });
  await accountStub(c.env, acct.id).setAccountId(acct.id);
  await audit(c.env, acct.id, p.clerkId, "account.create", { handle });
  return c.json({ id: acct.id, handle: acct.handle }, 201);
});

app.patch("/v1/account", async (c) => {
  const id = requireAdmin(await principal(c));
  const body = (await c.req.json()) as { handle?: string; daily_cap_micros?: number | null; monthly_cap_micros?: number | null; allow_transports?: unknown; deny_transports?: unknown; oauth_daily_cap_micros?: number | null; mcp_confirm_above_micros?: number | null; paused?: boolean; telephony_countries?: string[]; auto_recharge?: { threshold_usd: number; amount_usd: number } | null };
  const acct = await getAccount(c.env, id);
  if (body.auto_recharge !== undefined) {
    throw new ApiError("money_moved", "auto-recharge moved to tally: set an auto-allowance rule there", { topup_url: topupUrl(c.env) });
  }
  if (body.handle !== undefined) {
    if (acct?.handle) throw new ApiError("conflict", "handle can't be changed once set");
    await c.env.DB.prepare("UPDATE accounts SET handle = ? WHERE id = ?").bind(validateHandle(body.handle), id).run().catch((e) => {
      throw String(e).includes("UNIQUE") ? new ApiError("conflict", "handle taken") : e;
    });
  }
  if (body.daily_cap_micros !== undefined) {
    const v = body.daily_cap_micros;
    if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new ApiError("bad_request", "daily_cap_micros must be a non-negative integer or null");
    await c.env.DB.prepare("UPDATE accounts SET daily_cap_micros = ? WHERE id = ?").bind(v, id).run();
  }
  if (body.monthly_cap_micros !== undefined) {
    const v = body.monthly_cap_micros;
    if (v !== null && !(Number.isSafeInteger(v) && v >= 0)) throw new ApiError("bad_request", "monthly_cap_micros must be a non-negative integer or null");
    await c.env.DB.prepare("UPDATE accounts SET monthly_cap_micros = ? WHERE id = ?").bind(v, id).run();
  }
  if (body.allow_transports !== undefined) {
    const list = validateTransports(body.allow_transports);
    await c.env.DB.prepare("UPDATE accounts SET allow_transports = ? WHERE id = ?").bind(list?.length ? JSON.stringify(list) : null, id).run();
  }
  if (body.deny_transports !== undefined) {
    const list = validateTransports(body.deny_transports);
    await c.env.DB.prepare("UPDATE accounts SET deny_transports = ? WHERE id = ?").bind(list?.length ? JSON.stringify(list) : null, id).run();
  }
  if (body.paused !== undefined) await c.env.DB.prepare("UPDATE accounts SET paused = ? WHERE id = ?").bind(body.paused ? 1 : 0, id).run();
  if (body.oauth_daily_cap_micros !== undefined) {
    const v = body.oauth_daily_cap_micros;
    if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new ApiError("bad_request", "oauth_daily_cap_micros must be a non-negative integer or null");
    await c.env.DB.prepare("UPDATE accounts SET oauth_daily_cap_micros = ? WHERE id = ?").bind(v, id).run();
  }
  if (body.mcp_confirm_above_micros !== undefined) {
    const v = body.mcp_confirm_above_micros;
    if (v !== null && !(Number.isInteger(v) && v >= 0)) throw new ApiError("bad_request", "mcp_confirm_above_micros must be a non-negative integer or null");
    await c.env.DB.prepare("UPDATE accounts SET mcp_confirm_above_micros = ? WHERE id = ?").bind(v, id).run();
  }
  if (body.telephony_countries !== undefined) {
    const list = parseCountries(body.telephony_countries);
    if (!list) throw new ApiError("bad_request", `telephony_countries must be an array of: ${Object.keys(INTL_COUNTRIES).join(", ")}`);
    await c.env.DB.prepare("UPDATE accounts SET telephony_countries = ? WHERE id = ?").bind(list.length ? JSON.stringify(list) : null, id).run();
    await syncAccountEndpoints(c.env, id); // numbers in countries no longer allowed stop receiving
  }
  if (body.daily_cap_micros !== undefined || body.monthly_cap_micros !== undefined || body.paused !== undefined) {
    const row = await c.env.DB.prepare("SELECT paused, daily_cap_micros, monthly_cap_micros FROM accounts WHERE id = ?").bind(id).first<{ paused: number; daily_cap_micros: number | null; monthly_cap_micros: number | null }>();
    await accountStub(c.env, id).setControls({ paused: !!row?.paused, dailyCapMicros: row?.daily_cap_micros ?? null, monthlyCapMicros: row?.monthly_cap_micros ?? null });
  }
  await invalidateAccount(c.env, id);
  const updated = await getAccount(c.env, id);
  if (body.paused !== undefined) await syncAccountPaused(c.env, id, !!body.paused);
  else if (body.daily_cap_micros !== undefined || body.monthly_cap_micros !== undefined) await flushAccountTopicLeases(c.env, id);
  if (body.allow_transports !== undefined || body.deny_transports !== undefined) {
    const t = accountTransportsOf(updated);
    await syncAccountTopics(c.env, id, t.allow, t.deny);
  }
  await audit(c.env, id, actorOf(await principal(c)), "account.update", body);
  return c.json(updated);
});

// DBA domain ownership proof (^dba-domain-proof): public on BASE_URL only, written with the operator key.
app.get("/.well-known/devicebasedauth.json", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));
// This site's audience, for one-click registration at devicebasedauth.org.
app.get("/.well-known/dba-audience.json", (c) => audienceSetup(c.req.raw, c.env, c.env.BASE_URL));
app.get("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));
app.put("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));
app.delete("/v1/dba/domain-proof", (c) => domainProof(c.req.raw, c.env, c.env.BASE_URL));

// Public halves of subetha's own site-event keys (DBA B11 J7); empty until SITE_EVENT_KEYS is set.
app.get("/.well-known/jwks.json", (c) => siteEventJwksResponse(c.env));

app.get("/.well-known/dba-site.json", (c) => c.json({"name": "subetha.us", "namespace": "subetha", "origin": "https://subetha.us", "summary_url": "https://subetha.us/v1/dba/summary", "openapi_url": "https://subetha.us/openapi.json", "llms_url": "https://subetha.us/llms.txt", "mcp_url": "https://subetha.us/mcp", "link_url": "https://subetha.us/console/#tab=devices", "link_status_url": "https://subetha.us/v1/dba/link-status", "signin_url": "https://subetha.us/console/#signin=dba", "deposit_url": "https://subetha.us/console/#tab=billing", "events_jwks_url": "https://subetha.us/.well-known/jwks.json", "service_tokens": ["joined-view", "events", "link-check"], "credential_spend_version": 1, "credential_spend_covers_recurring": true}));

app.get("/v1/dba/summary", async (c) => {
  const p = await principal(c);
  const id = requireAccount(p);
  if (p.kind === "device") {
    if (!p.dba?.allows("account:read")) throw new ApiError("forbidden", "account:read is required");
  } else requireAdmin(p);
  const acct = await getAccount(c.env, id);
  if (!acct) throw new ApiError("not_found");
  const cost = await meterApiRequest(c.env, id, p, "summary", "account_summary");
  const summary = await accountStub(c.env, id).summary(summaryCredentialIds(c.req.query("credentials")));
  const flags = await c.env.DB.prepare("SELECT frozen_since FROM accounts WHERE id = ?").bind(id).first<{ frozen_since: number | null }>();
  await audit(c.env, id, p.kind === "device" && p.dba?.service ? "devicebasedauth.org joined view" : actorOf(p), "account.read", {});
  c.header("X-Cost-Microdollars", String(cost)); c.header("x-cost-micros", String(cost)); c.header("X-Balance-Microdollars", String(summary.available));
  return c.json({ credential_spend_version: 1, credential_spend_month: summary.month, spent_month_by_credential: summary.credentials, site: "subetha.us", account: id, handle: acct.handle, status: flags?.frozen_since ? "frozen" : acct.paused ? "paused" : "active",
    balance_microdollars: summary.available, held_microdollars: summary.reserved, spent_today_microdollars: summary.spentToday, spent_month_microdollars: summary.spentMonth,
    caps: { daily_microdollars: acct.daily_cap_micros, monthly_microdollars: acct.monthly_cap_micros ?? null }, tier: tierFor(PRICES, acct.topups_12mo_micros), refundable: false,
    links: { dashboard: "https://subetha.us/console/", deposit: "https://subetha.us/console/#tab=billing" }, as_of: new Date().toISOString(), cost_microdollars: cost });
});

/**
 * A frozen account that has money again (added in tally, which tells subetha nothing) delivers
 * again at once; the daily rent run bills what it owes.
 */
async function unfreezeIfFunded(env: Env, id: string, available: number): Promise<void> {
  if (available <= 0) return;
  const r = await env.DB.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ? AND frozen_since IS NOT NULL").bind(id).run();
  if (!r.meta.changes) return;
  await invalidateAccount(env, id);
  await syncAccountEndpoints(env, id);
  await audit(env, id, "system", "account.unfrozen", { available_micros: available });
}

app.get("/v1/balance", async (c) => {
  const id = requireAdmin(await principal(c));
  const b = await accountStub(c.env, id).balance();
  await unfreezeIfFunded(c.env, id, b.available);
  return c.json({ available_usd_micros: b.available, reserved_usd_micros: b.reserved });
});

app.get("/v1/ledger", async (c) => {
  const id = requireAdmin(await principal(c));
  // `cursor` (opaque, J8 conventions) and the older `after` sequence are the same position.
  const afterRaw = Number(c.req.query("cursor") ?? c.req.query("after") ?? 0);
  const after = Number.isFinite(afterRaw) && afterRaw >= 0 ? Math.floor(afterRaw) : 0;
  const limitRaw = Number(c.req.query("limit") ?? 100);
  const limit = Math.min(Math.max(Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 100, 1), 1000);
  const entries = await accountStub(c.env, id).entries(after, limit);
  return c.json({ entries, next_cursor: entries.length === limit ? String(entries[entries.length - 1]!.seq) : null });
});

app.get("/v1/usage", async (c) => {
  const id = requireAdmin(await principal(c));
  const days = Math.min(Math.max(Math.floor(Number(c.req.query("days") ?? 30)) || 30, 1), 90);
  return c.json({ categories: USAGE_LABELS, ...(await accountStub(c.env, id).usage(days)) });
});

/** Operator metering export for provider invoice reconciliation (PRINCIPLES.md §4.1.7). */
app.get("/v1/operator/metering", async (c) => {
  const want = c.env.CHAT_OPERATOR_TOKEN;
  const got = c.req.header("x-operator-token") ?? "";
  if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator metering requires the operator token");
  const parseTs = (raw: string | undefined, fallback: number, name: string): number => {
    if (!raw) return fallback;
    const num = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
    if (!Number.isFinite(num)) throw new ApiError("bad_request", `${name} must be an ISO timestamp or epoch ms`);
    return Math.floor(num);
  };
  const now = Date.now();
  const to = parseTs(c.req.query("to"), now, "to");
  const from = parseTs(c.req.query("from"), to - 30 * 86_400_000, "from");
  if (from >= to) throw new ApiError("bad_request", "from must be earlier than to");
  if (to - from > 400 * 86_400_000) throw new ApiError("bad_request", "range cannot exceed 400 days");

  const { results } = await c.env.DB.prepare(
    `SELECT j.kind, j.amount, j.ref,
            COALESCE(
              CASE WHEN j.meta LIKE 'sku=%' THEN j.meta ELSE NULL END,
              (SELECT r.meta FROM ledger_journal r WHERE r.account_id = j.account_id AND r.ref = j.ref AND r.kind = 'reserve' LIMIT 1),
              j.meta
            ) AS sku_meta
       FROM ledger_journal j
      WHERE j.time >= ? AND j.time < ? AND j.kind IN ('charge', 'reserve', 'settle', 'release', 'lease', 'lease_return')`,
  ).bind(from, to).all<{ kind: string; amount: number; ref: string; sku_meta: string | null }>();

  const inferSku = (ref: string, meta: string | null): string => {
    if (meta) {
      const m = /(?:^|[,;\s])sku=([a-z0-9_]+)/i.exec(meta);
      if (m) return m[1]!;
    }
    if (ref.startsWith("pub:")) return "publish";
    if (ref.startsWith("live:")) return "deliver_live";
    if (ref.startsWith("dry:") || ref.startsWith("api:")) return "api_request";
    if (ref.startsWith("ask:")) return "ask";
    if (ref.startsWith("rent:dev:") || ref.startsWith("devrent:")) return "device_rent_day";
    if (ref.startsWith("rent:ep:") || ref.startsWith("eprent:")) return "endpoint_rent_day";
    if (ref.startsWith("up:")) return "attachment_upload";
    if (ref.startsWith("ret:")) return "retention_message_day";
    return "unattributed";
  };

  const skus: Record<string, { events: number; revenue_micros: number }> = {};
  let totalRevenueMicros = 0;
  for (const row of results) {
    if (row.kind === "lease" || row.kind === "lease_return") {
      // A topic's lease: live delivery and retention, plus the owner's own publishes it paid for.
      const pub = row.kind === "lease_return" ? leasePublishes(row.sku_meta) : { micros: 0, count: 0 };
      const live = (skus["deliver_live"] ??= { events: 0, revenue_micros: 0 });
      live.revenue_micros += -row.amount - pub.micros;
      if (pub.count) {
        const p = (skus["publish"] ??= { events: 0, revenue_micros: 0 });
        p.events += pub.count;
        p.revenue_micros += pub.micros;
      }
      totalRevenueMicros += -row.amount;
      continue;
    }
    const sku = inferSku(row.ref, row.sku_meta);
    const entry = (skus[sku] ??= { events: 0, revenue_micros: 0 });
    if (row.kind === "reserve" || row.kind === "charge") entry.events++;
    else if (row.kind === "release") entry.events = Math.max(0, entry.events - 1);
    entry.revenue_micros += -row.amount;
    totalRevenueMicros += -row.amount;
  }
  for (const entry of Object.values(skus)) entry.revenue_micros = Math.max(0, entry.revenue_micros);
  totalRevenueMicros = Math.max(0, totalRevenueMicros);

  return c.json({
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    total_revenue_micros: totalRevenueMicros,
    total_revenue_usd: Math.round(totalRevenueMicros) / 1e6,
    skus,
  });
});

/** Operator circuit breaker inspection and manual trip/clear (PRINCIPLES.md §4.3.1). */
app.get("/v1/operator/circuits", async (c) => {
  const want = c.env.CHAT_OPERATOR_TOKEN;
  const got = c.req.header("x-operator-token") ?? "";
  if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator circuits require the operator token");
  const [telephony, relay] = await Promise.all([c.env.CACHE.get(CIRCUIT_KEY), checkRelayCircuit(c.env)]);
  return c.json({ telephony: telephony ?? null, relay: relay ?? null });
});

app.put("/v1/operator/circuits", async (c) => {
  const want = c.env.CHAT_OPERATOR_TOKEN;
  const got = c.req.header("x-operator-token") ?? "";
  if (!want || !got || !timingSafeEqual(got, want)) throw new ApiError("unauthorized", "operator circuits require the operator token");
  const body = await c.req.json<{ circuit?: string; open?: boolean; reason?: string; ttl_s?: number }>().catch(() => null);
  if (!body || (body.circuit !== "relay" && body.circuit !== "telephony") || typeof body.open !== "boolean") {
    throw new ApiError("bad_request", 'body must be { "circuit": "relay" | "telephony", "open": boolean, "reason"?: string, "ttl_s"?: number }');
  }
  const ttlS = body.ttl_s !== undefined ? Math.min(Math.max(Math.floor(Number(body.ttl_s)), 60), 30 * 86_400) : 2 * 86_400;
  if (!Number.isFinite(ttlS)) throw new ApiError("bad_request", "ttl_s must be a positive number");
  const reason = (body.reason ?? "operator manual trip").trim().slice(0, 240) || "operator manual trip";
  if (body.circuit === "relay") {
    if (body.open) await tripRelayCircuit(c.env, reason, ttlS);
    else await clearRelayCircuit(c.env);
  } else {
    if (body.open) {
      await c.env.CACHE.put(CIRCUIT_KEY, `open: ${reason}`, { expirationTtl: ttlS });
      emitMetric(c.env, { accountId: "system", event: "circuit", transport: "sms", outcome: "tripped", detail: reason });
    } else {
      await c.env.CACHE.delete(CIRCUIT_KEY);
    }
  }
  const [telephony, relay] = await Promise.all([c.env.CACHE.get(CIRCUIT_KEY), checkRelayCircuit(c.env)]);
  return c.json({ telephony: telephony ?? null, relay: relay ?? null });
});

app.get("/v1/audit", async (c) => {
  const id = requireAdmin(await principal(c));
  const before = Number(c.req.query("before") ?? 0) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
  const { results } = await c.env.DB.prepare("SELECT id, actor, action, detail, time FROM audit_log WHERE account_id = ? AND id < ? ORDER BY id DESC LIMIT ?")
    .bind(id, before, limit).all<{ id: number; actor: string; action: string; detail: string | null; time: number }>();
  const entries = results.map((r) => {
    let detail: unknown = r.detail;
    try { detail = r.detail ? JSON.parse(r.detail) : null; } catch { /* stored as text */ }
    return { ...r, detail };
  });
  return c.json({ entries, next_before: entries.length === limit ? entries[entries.length - 1]!.id : null });
});

function assertSafeRedirectUrl(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ApiError("bad_request", `${name} must be a valid URL`);
  }
  const isLocal = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (u.protocol !== "https:" && !isLocal) throw new ApiError("bad_request", `${name} must use https://`);
  return u.toString();
}

// ---------------- billing ----------------
// Money moved to tally (tally.devicebasedauth.org): the linked devicebasedauth.org identity adds
// money there and moves it into its subetha allowance. Old clients get the way there.
app.post("/v1/billing/checkout", async (c) => {
  requireAdmin(await principal(c));
  throw new ApiError("money_moved", undefined, { topup_url: topupUrl(c.env) });
});

app.post("/v1/hooks/clerk", async (c) => {
  const provider = getSignInProvider(c.env);
  const evt = await provider.parseWebhook(c.req.raw, c.env);
  const dedupeKey = `${provider.name}_evt:${evt.eventId}`;
  if (await c.env.CACHE.get(dedupeKey)) return c.json({ received: true, duplicate: true });

  if (evt.kind === "ignored") {
    await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
    return c.json({ received: true, ignored: true });
  }

  const acct = await c.env.DB.prepare("SELECT id, email, daily_cap_micros, monthly_cap_micros FROM accounts WHERE clerk_id = ?")
    .bind(evt.subject)
    .first<{ id: string; email: string | null; daily_cap_micros: number | null; monthly_cap_micros: number | null }>();
  if (!acct) {
    await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
    return c.json({ received: true, ignored: true });
  }

  if (evt.kind === "email_updated") {
    if (evt.email !== acct.email) {
      await c.env.DB.prepare("UPDATE accounts SET email = ? WHERE id = ?").bind(evt.email, acct.id).run();
      await invalidateAccount(c.env, acct.id);
      await audit(c.env, acct.id, provider.name, "account.email_updated", { via: `${provider.name}_webhook` });
    }
    await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
    return c.json({ received: true });
  }

  const now = Date.now();
  const { results: tokRows } = await c.env.DB.prepare("SELECT id FROM tokens WHERE account_id = ? AND revoked_at IS NULL").bind(acct.id).all<{ id: string }>();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE accounts SET paused = 1, auto_recharge = NULL WHERE id = ?").bind(acct.id),
    c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, acct.id),
    c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").bind(now, acct.id),
  ]);
  for (const r of tokRows) await invalidateToken(c.env, r.id);
  await accountStub(c.env, acct.id).setControls({ paused: true, dailyCapMicros: acct.daily_cap_micros, monthlyCapMicros: acct.monthly_cap_micros });
  await syncAccountPaused(c.env, acct.id, true);
  await invalidateAccount(c.env, acct.id);
  await audit(c.env, acct.id, provider.name, "account.clerk_deleted", { event: evt.rawType, revoked_tokens: tokRows.length });
  await c.env.CACHE.put(dedupeKey, "1", { expirationTtl: 86_400 });
  return c.json({ received: true });
});

// ---------------- tokens ----------------
app.get("/v1/tokens", async (c) => {
  const id = requireAdmin(await principal(c));
  const { results } = await c.env.DB.prepare("SELECT id, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at, revoked_at FROM tokens WHERE account_id = ? ORDER BY created_at DESC").bind(id).all();
  return c.json({ tokens: results.map((r) => ({ ...r, scopes: JSON.parse(r.scopes as string), transports: r.transports ? JSON.parse(r.transports as string) : null, deny_transports: r.deny_transports ? JSON.parse(r.deny_transports as string) : null, origins: r.origins ? JSON.parse(r.origins as string) : null, ips: r.ips ? JSON.parse(r.ips as string) : null })) });
});

app.post("/v1/tokens", async (c) => {
  const p = await principal(c);
  const id = requireAdmin(p);
  const body = (await c.req.json()) as { name?: unknown; scopes?: unknown; transports?: unknown; deny_transports?: unknown; daily_cap_usd?: unknown; total_cap_usd?: unknown; origins?: string[]; ips?: string[]; expires_in_s?: unknown };
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 120)) throw new ApiError("bad_request", "name must be a string up to 120 chars");
  const parseCapUsd = (v: unknown, field: string): number | null => {
    if (v === undefined || v === null) return null;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new ApiError("bad_request", `${field} must be a non-negative number`);
    return Math.round(v * 1e6);
  };
  const dailyCapMicros = parseCapUsd(body.daily_cap_usd, "daily_cap_usd");
  const totalCapMicros = parseCapUsd(body.total_cap_usd, "total_cap_usd");
  let expiresAt: number | null = null;
  if (body.expires_in_s !== undefined && body.expires_in_s !== null) {
    if (typeof body.expires_in_s !== "number" || !Number.isSafeInteger(body.expires_in_s) || body.expires_in_s <= 0) {
      throw new ApiError("bad_request", "expires_in_s must be a positive integer");
    }
    expiresAt = Date.now() + body.expires_in_s * 1000;
  }
  const scopes = validateScopes(body.scopes);
  const transports = validateTransports(body.transports);
  const denyTransports = validateTransports(body.deny_transports);
  if (body.origins && (!Array.isArray(body.origins) || !body.origins.every((o) => /^https?:\/\/[^/]+$/.test(o)))) throw new ApiError("bad_request", "origins must be like https://example.com");
  if (body.origins?.length && (scopes.length !== 1 || !isPublishableScope(scopes[0]!))) throw new ApiError("bad_request", "publishable (origin-bound) tokens must have exactly one topic or namespace (@handle/<prefix>_*) scope");
  if (body.ips !== undefined && (!Array.isArray(body.ips) || body.ips.length > 32 || !body.ips.every((e) => typeof e === "string" && parseCidr(e)))) {
    throw new ApiError("bad_request", "ips must be up to 32 IPv4/IPv6 addresses or CIDR ranges, like 203.0.113.0/24");
  }
  if (body.origins?.length && dailyCapMicros === null) throw new ApiError("bad_request", "publishable tokens need a daily_cap_usd");
  // A token can't grant more than its creator has (scopes, spend caps, expiry, transports, origins, IPs).
  if (p.kind === "token") {
    if (!scopeAllows(p.scopes, "admin")) throw new ApiError("forbidden");
    if (p.caps.daily !== null && (dailyCapMicros === null || dailyCapMicros > p.caps.daily)) {
      throw new ApiError("forbidden", "token cannot exceed its creator's daily_cap_usd");
    }
    if (p.caps.total !== null && (totalCapMicros === null || totalCapMicros > p.caps.total)) {
      throw new ApiError("forbidden", "token cannot exceed its creator's total_cap_usd");
    }
    if (p.expiresAt != null && (expiresAt === null || expiresAt > p.expiresAt)) {
      throw new ApiError("forbidden", "token cannot outlive its creator");
    }
    if (p.transports && (!transports || !transports.every((x) => p.transports!.includes(x)))) {
      throw new ApiError("forbidden", "token transports must be a subset of its creator's transports");
    }
    if (p.denyTransports?.length) {
      const childDenied = new Set(denyTransports ?? []);
      if (!p.denyTransports.every((x) => childDenied.has(x))) {
        throw new ApiError("forbidden", "token must inherit its creator's deny_transports");
      }
    }
    if (p.origins?.length && (!body.origins?.length || !body.origins.every((o) => p.origins!.includes(o)))) {
      throw new ApiError("forbidden", "token origins must be a subset of its creator's origins");
    }
    if (p.ips?.length && (!body.ips?.length || !body.ips.every((ip) => p.ips!.includes(ip.trim())))) {
      throw new ApiError("forbidden", "token ips must be a subset of its creator's ips");
    }
  }
  const t = await newTokenSecret();
  await c.env.DB.prepare("INSERT INTO tokens (id, account_id, secret_hash, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(t.id, id, t.hash, (body.name as string | undefined) ?? "", JSON.stringify(scopes), transports ? JSON.stringify(transports) : null, denyTransports ? JSON.stringify(denyTransports) : null, dailyCapMicros, totalCapMicros, body.origins?.length ? JSON.stringify(body.origins) : null, body.ips?.length ? JSON.stringify(body.ips.map((e) => e.trim())) : null, expiresAt, Date.now()).run();
  await audit(c.env, id, actorOf(p), "token.create", { id: t.id, scopes });
  return c.json({ id: t.id, token: t.token, scopes, note: "The token is shown once. Store it securely." }, 201);
});

app.delete("/v1/tokens/:id", async (c) => {
  const p = await principal(c);
  const id = requireAdmin(p);
  const tokenId = c.req.param("id");
  const r = await c.env.DB.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(Date.now(), tokenId, id).run();
  if (!r.meta.changes) throw new ApiError("not_found");
  await invalidateToken(c.env, tokenId);
  // Promptly close any live WebSocket/SSE streams opened with this token (PRINCIPLES.md §10.2).
  const topics = await c.env.DB.prepare("SELECT name FROM topics WHERE owner_account_id = ?").bind(id).all<{ name: string }>();
  for (const t of topics.results) await topicStub(c.env, t.name).closeToken(tokenId, 4403, "token revoked");
  await audit(c.env, id, actorOf(p), "token.revoke", { id: tokenId });
  return c.json({ revoked: true });
});

// ---------------- topics ----------------
app.get("/v1/topics", async (c) => {
  const id = requireTopics(await principal(c));
  const { results } = await c.env.DB.prepare(
    `SELECT t.name, t.policy, t.created_at,
            (SELECT COUNT(*) FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id
              WHERE s.topic = t.name AND e.verified_at IS NOT NULL AND s.paused = 0) AS endpoint_subscriptions
       FROM topics t WHERE t.owner_account_id = ? ORDER BY t.name`,
  ).bind(id).all();
  return c.json({ topics: results.map((r) => ({ name: r.name, policy: JSON.parse(r.policy as string), endpoint_subscriptions: Number(r.endpoint_subscriptions ?? 0), created_at: r.created_at })) });
});

app.get("/v1/topics/:topic{.+}", async (c) => {
  const p = await principal(c);
  const name = c.req.param("topic");
  // A scoped DBA subscriber may inspect its own topic's policy for safe app setup.
  // It cannot enumerate topics, inspect another owner's policy or change any settings.
  const id = p.kind === "device" && p.dba
    ? (requireDbaGrant(p, "subscribe", name), requireAccount(p))
    : requireTopics(p);
  const stub = topicStub(c.env, name);
  const meta = await stub.getMeta();
  if (!meta || meta.owner !== id) throw new ApiError("not_found");
  const subscribers = await stub.subscriberCounts();
  return c.json({ ...meta, subscribers });
});

app.put("/v1/topics/:topic{.+}", async (c) => {
  const p = await principal(c);
  const name = c.req.param("topic");
  // A DBA device with subetha:topics:setup on this topic may create it and set the fields in
  // DEVICE_POLICY_FIELDS; the rest of an existing policy is kept. Other callers need topics or admin.
  const device = p.kind === "device" && Boolean(p.dba);
  const id = device ? (requireDbaGrant(p, "topics:setup", name), requireAccount(p)) : requireTopics(p);
  if (!isTopic(name)) throw new ApiError("invalid_topic");
  const body = (await c.req.json().catch(() => ({}))) as { policy?: unknown };
  const asked = validatePolicy(body.policy ?? {});
  const stub = topicStub(c.env, name);
  const existing = await stub.getMeta();
  if (existing && existing.owner !== id) throw new ApiError("forbidden", "topic belongs to another account");
  const policy = device ? devicePolicy(asked, existing?.policy) : asked;
  await refuseChatTopic(c, name, existing);
  if (!existing && (await autoCreateOwnerFor(c.env, id, name)) !== id) throw new ApiError("forbidden", "you can only create topics in your own @handle namespace, secret t_ topics, or global names you own (GET /v1/names/{name})");
  if (policy.dead_letter !== undefined) await checkDeadLetterTopic(c, id, name, policy.dead_letter);
  const acct = await getAccount(c.env, id);
  const meta: TopicMeta & { tier: string } = { name, owner: id, policy, created_at: existing?.created_at ?? Date.now(), tier: tierFor(PRICES, acct?.topups_12mo_micros ?? 0) };
  await stub.configure(meta, accountTransportsOf(acct));
  await recordTopic(c.env, meta);
  await audit(c.env, id, actorOf(p), existing ? "topic.update" : "topic.create", { name, policy });
  return c.json(meta, existing ? 200 : 201);
});

app.delete("/v1/topics/:topic{.+}", async (c) => {
  const p = await principal(c);
  const id = requireAdmin(p);
  const name = c.req.param("topic");
  if (!isTopic(name)) throw new ApiError("invalid_topic");
  const stub = topicStub(c.env, name);
  const existing = await stub.getMeta();
  if (!existing || existing.owner !== id) throw new ApiError("not_found");
  await refuseChatTopic(c, name, existing);
  await deleteTopic(c.env, id, name, (w) => c.executionCtx.waitUntil(w));
  await audit(c.env, id, actorOf(p), "topic.delete", { name });
  return c.json({ deleted: true });
});

/** A device's policy change: only DEVICE_POLICY_FIELDS, with every other field of the current policy kept. */
function devicePolicy(asked: TopicPolicy, current: TopicPolicy | undefined): TopicPolicy {
  const allowed = new Set<string>(DEVICE_POLICY_FIELDS);
  const refused = Object.keys(asked).filter((k) => !allowed.has(k));
  if (refused.length) throw new ApiError("forbidden", `a devicebasedauth.org device may set only ${DEVICE_POLICY_FIELDS.join(", ")} (not ${refused.join(", ")})`);
  const kept = Object.fromEntries(Object.entries(current ?? {}).filter(([k]) => !allowed.has(k)));
  return { ...kept, ...asked } as TopicPolicy;
}

/** A dead-letter topic (ROUTING_PLAN.md §3): another existing topic of the same owner, not a chat room. */
async function checkDeadLetterTopic(c: C, owner: string, name: string, target: string) {
  if (target === name) throw new ApiError("bad_request", "a topic can't be its own dead_letter topic");
  const meta = await topicStub(c.env, target).getMeta();
  if (!meta || meta.owner !== owner) throw new ApiError("bad_request", "dead_letter must be an existing topic of yours (create it first)");
  if (meta.policy.chat) throw new ApiError("bad_request", "dead_letter can't be a chat topic");
}

/** Chat rooms are managed through /v1/chat (their policy carries the workspace's access rules). */
async function refuseChatTopic(c: C, name: string, existing: TopicMeta | null) {
  const room = parseChatTopic(name);
  if (existing?.policy.chat || (room && (await isWorkspace(c.env, room.workspace)))) {
    throw new ApiError("conflict", "this topic belongs to a chat workspace; manage it with /v1/chat");
  }
}

app.get("/v1/traces/:id", async (c) => {
  const p = await principal(c);
  requireAdmin(p);
  const topic = c.req.query("topic");
  if (!topic || !isTopic(topic)) throw new ApiError("bad_request", "?topic= is required");
  const t = unwrap(await topicStub(c.env, topic).getTrace(c.req.param("id"), callerOf(p)));
  if (!t) throw new ApiError("not_found");
  return c.json(t);
});

app.post("/v1/ack", async (c) => {
  const p = await principal(c);
  const body = (await c.req.json()) as { topic?: string; id?: string; via?: string };
  if (!body.topic || !isTopic(body.topic) || !body.id) throw new ApiError("bad_request", "topic and id are required");
  if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", body.topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
  requireDbaGrant(p, "subscribe", body.topic);
  const known = unwrap(await topicStub(c.env, body.topic).ackAs(body.id, String(body.via ?? "http").slice(0, 16), callerOf(p)));
  if (!known) throw new ApiError("not_found", "no such message on this topic (unknown or expired)");
  return c.json({ acked: true });
});

/** One new delivery of a stored message to one endpoint subscription (ROUTING_PLAN.md §3, dead-letter replay). */
app.post("/v1/redeliver", async (c) => {
  const p = await principal(c);
  requireAdmin(p);
  const body = (await c.req.json().catch(() => ({}))) as { topic?: unknown; id?: unknown; subscription?: unknown };
  if (typeof body.topic !== "string" || !isTopic(body.topic) || typeof body.id !== "string" || !body.id || typeof body.subscription !== "string" || !body.subscription) {
    throw new ApiError("bad_request", "topic, id and subscription are required");
  }
  const r = unwrap(await topicStub(c.env, body.topic).redeliver(body.id.slice(0, 64), body.subscription.slice(0, 64), callerOf(p)));
  c.header("X-Cost-Micros", String(r.cost_micros));
  return c.json(r, 202);
});

registerControlRoutes(app, principal);
registerNameRoutes(app, principal);
// Before the chat routes: /v1/chat/links would otherwise read as a workspace named "links".
registerChatLinkRoutes(app, principal);
// Likewise /v1/chat/bridges and /v1/chat/bridge-requests.
registerChatBridgeRoutes(app, principal);
registerCrossSearchRoute(app, principal);
// And /v1/chat/me.
registerPersonalFeedRoutes(app, principal);
registerChatRoutes(app, principal, (c, parsed) => doPublish(c, parsed));
registerJoinRoutes(app, principal);
registerCommandRoutes(app, principal);
registerIntegrationRoutes(app, principal);
registerHistoryRoutes(app, principal);
registerE2eeRoutes(app, principal);
registerIngestRoutes(app, principal);
registerPaymentRoutes(app, principal);
registerKeyRoutes(app, principal);
registerDbaRoutes(app, principal);
registerTransformRoutes(app, principal);
registerAsMeRoutes(app, principal);
registerGuardedVoiceRoutes(app, principal);
registerAskRoute(app, principal);
registerSiteEventRoutes(app as never);
registerLeakedKeyRoutes(app as never);
registerDbaSigninRoutes(app, principal);
registerClerkLinkRoutes(app, principal);
registerExportRoutes(app, principal);
registerMcp(app);
registerConnectorRoutes(app);

// ---------------- local development ----------------
app.post("/v1/dev/bootstrap", async (c) => {
  if (c.env.ENVIRONMENT !== "local" || !c.env.DEV_BOOTSTRAP_SECRET) throw new ApiError("not_found");
  const body = (await c.req.json()) as { secret?: string; handle?: string; credit_usd?: number };
  if (body.secret !== c.env.DEV_BOOTSTRAP_SECRET) throw new ApiError("unauthorized");
  const acct = await createAccount(c.env, { handle: body.handle ? validateHandle(body.handle) : null, clerkId: null });
  await accountStub(c.env, acct.id).setAccountId(acct.id);
  // Play money in the local tally (npm run dev:local in ../tally; tests use test/fake-tally.ts).
  if (body.credit_usd) {
    const payer = await payerOf(c.env, acct.id);
    if (!payer || !(await devFund(c.env, payer, Math.round(body.credit_usd * 100) * 10_000, `bootstrap-${acct.id}`))) throw new ApiError("provider_unavailable", "the local tally did not take the starting credit");
  }
  const t = await newTokenSecret();
  await c.env.DB.prepare("INSERT INTO tokens (id, account_id, secret_hash, name, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(t.id, acct.id, t.hash, "dev", JSON.stringify(["admin"]), Date.now()).run();
  return c.json({ account_id: acct.id, handle: acct.handle, token: t.token }, 201);
});

// ---------------- ntfy-compatible publish / subscribe ----------------
const TRACEPARENT_RE = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const TRACESTATE_RE = /^[\x20-\x7e]{1,512}$/;

/** Extracts a valid W3C Trace Context (`traceparent` and optional `tracestate`) from headers or MCP `_meta`. */
export function parseTraceContext(src: Headers | Record<string, unknown> | undefined): { traceparent: string; tracestate?: string } | undefined {
  if (!src) return undefined;
  const get = (k: string) => (src instanceof Headers ? src.get(k) : typeof src[k] === "string" ? (src[k] as string) : null);
  const tp = get("traceparent")?.trim().toLowerCase();
  if (!tp) return undefined;
  const m = TRACEPARENT_RE.exec(tp);
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return undefined;
  const ts = get("tracestate")?.trim();
  return { traceparent: tp, ...(ts && TRACESTATE_RE.test(ts) ? { tracestate: ts } : {}) };
}

async function doPublish(c: C, parsed: ParsedPublish): Promise<Response> {
  const p = await principal(c);
  const env = parsed.envelope;
  if (!isTopic(env.topic)) throw new ApiError("invalid_topic");
  if (p.kind === "token" && !scopeAllows(p.scopes, "publish", env.topic)) throw new ApiError("forbidden", "token lacks publish scope for this topic");
  requireDbaGrant(p, "publish", env.topic);
  const problems = validateEnvelope(env);
  if (problems.length) throw new ApiError("invalid_message", problems.join("; "));
  if (!parsed.dryRun) {
    const relayCircuit = await checkRelayCircuit(c.env);
    if (relayCircuit) throw new ApiError("provider_unavailable", `relay circuit breaker is active: ${relayCircuit}`);
  }
  // If the message carries an enrolled device signature, ensure that device has not been revoked or paused.
  if (env.sig && typeof env.sender === "string") {
    const dev = await c.env.DB.prepare("SELECT paused, revoked_at FROM devices WHERE id = ?").bind(env.sender).first<{ paused: number; revoked_at: number | null }>();
    if (dev?.revoked_at) throw new ApiError("forbidden", "sender device has been revoked");
    if (dev?.paused) throw new ApiError("topic_paused", "sender device is paused");
  }
  const caller = callerOf(p);
  // Pre-check payer balance BEFORE writing attachment bytes to R2 (PRINCIPLES.md §4.3.2),
  // so unfunded or unauthorized attachment publishes never incur an unpaid R2 Class A write.
  if (parsed.file && !parsed.dryRun) {
    if (!c.env.FILES) throw new ApiError("unsupported", "attachments are not enabled");
    if (caller.accountId) {
      const acct = await getAccount(c.env, caller.accountId);
      if (acct?.paused) throw new ApiError("topic_paused", "account is paused");
      const tier = tierFor(PRICES, acct?.topups_12mo_micros ?? 0);
      const minCost = actionPriceMicros(PRICES, "publish", tier) + actionPriceMicros(PRICES, "attachment_upload", tier);
      const bal = await accountStub(c.env, caller.accountId).balance();
      if (bal.available < minCost) {
        throw new ApiError("insufficient_balance", undefined, { shortfall_usd_micros: minCost - bal.available, required_microdollars: minCost });
      }
    } else {
      const meta = await topicStub(c.env, env.topic).getMeta();
      if (!meta || !meta.policy.public_publish) throw new ApiError("unauthorized", "authentication required to publish to this topic");
      const ownerAcct = await getAccount(c.env, meta.owner);
      if (ownerAcct?.paused || meta.policy.paused) throw new ApiError("topic_paused");
      const tier = tierFor(PRICES, ownerAcct?.topups_12mo_micros ?? 0);
      const minCost = actionPriceMicros(PRICES, "publish", tier) + actionPriceMicros(PRICES, "attachment_upload", tier);
      const bal = await accountStub(c.env, meta.owner).balance();
      if (bal.available < minCost) {
        throw new ApiError("no_funded_owner", "topic owner cannot cover this anonymous publish", { shortfall_usd_micros: minCost - bal.available, required_microdollars: minCost, payer: "topic_owner" });
      }
    }
  }
  // Attachments go to R2 once funding is verified; discarded if the publish is later refused.
  let fileId: string | null = null;
  if (parsed.file) {
    const stored = await storeAttachment(c.env, parsed.file, parsed.dryRun);
    fileId = stored.fileId;
    env.attachment = stored.attachment;
  }
  const bodyHash = await sha256Hex(canonicalize({ ...env, route: parsed.route, file: parsed.file ? await sha256Hex(parsed.file.bytes) : undefined } as unknown as Json));
  let result;
  let transform: Record<string, unknown> | null = null;
  try {
    const room = parseChatTopic(env.topic);
    const chatWorkspace = !!room && (await isWorkspace(c.env, room.workspace));
    const autoOwner = chatWorkspace ? null : await autoCreateOwnerFor(c.env, caller.accountId, env.topic);
    const autoOwnerAcct = autoOwner ? await getAccount(c.env, autoOwner) : null;
    const autoAccountTransports = autoOwner ? accountTransportsOf(autoOwnerAcct) : undefined;
    const autoCreateTier = autoOwner ? tierFor(PRICES, autoOwnerAcct?.topups_12mo_micros ?? 0) : undefined;
    const input = {
      envelope: env,
      caller,
      autoCreateOwner: autoOwner,
      autoCreateAccountTransports: autoAccountTransports,
      autoCreateTier,
      autoCreateAccountPaused: !!autoOwnerAcct?.paused,
      chatWorkspace,
      idempotencyKey: parsed.idempotencyKey,
      bodyHash,
      dryRun: parsed.dryRun,
      attachmentBytes: parsed.file?.bytes.length ?? (parsed.uploads?.bytes || undefined),
      attachmentCount: parsed.uploads?.ids.length,
      route: parsed.route,
      ...(parseTraceContext(c.req.raw.headers) ? { traceContext: parseTraceContext(c.req.raw.headers) } : {}),
    };
    const stub = topicStub(c.env, env.topic);
    result = unwrap(await stub.publish({ ...input, transform: "ask" }));
    if (result.needs_transform) {
      // The topic's model transform (transforms.ts) runs here, outside its TopicDO, then the
      // rewritten message is published with the original request's idempotency hash.
      const asked = result.needs_transform;
      const done = await runTransform(c.env, env.topic, result.message, asked);
      if (done.reject) throw done.reject;
      transform = done.note;
      result = unwrap(await stub.publish({ ...input, envelope: done.envelope, transformed: done.note }));
      // The owner was charged for the transform too, so it counts in their X-Cost-Micros as in the quote.
      const charged = done.note.subetha_microdollars;
      if (caller.accountId === asked.owner && typeof charged === "number") result = { ...result, cost_micros: result.cost_micros + charged };
    }
  } catch (e) {
    if (fileId && !parsed.dryRun) await discardAttachment(c.env, fileId);
    throw e;
  }
  if (fileId && !parsed.dryRun) await recordAttachment(c.env, fileId, parsed.file!, env.topic, result);
  // Chat uploads named by the message now belong to it (chat/media.ts).
  if (parsed.uploads?.ids.length && !parsed.dryRun && !result.duplicate && result.message.id) {
    const meta = await topicStub(c.env, env.topic).getMeta();
    const expires = result.store_until ?? result.message.expires ?? Math.floor(Date.now() / 1000) + 12 * 3600;
    await bindUploads(c.env, parsed.uploads.ids, env.topic, meta!.owner, result.message.id, expires);
  }
  // A chat delete purged messages: their uploaded files go too (spec/chat.md §3.3).
  if (result.purged?.length) c.executionCtx.waitUntil(deleteMessageAttachments(c.env, env.topic, result.purged));
  if (result.created_topic) c.executionCtx.waitUntil(recordTopic(c.env, { name: env.topic, owner: caller.accountId!, policy: {}, created_at: Date.now() }));
  const headers: Record<string, string> = { "x-cost-micros": String(result.cost_micros), "x-message-id": result.message.id ?? "", ...(transform ? { "x-transform": transform.ok ? "ok" : `failed; reason=${String(transform.reason)}` } : {}) };
  if (result.dry_run) return c.json({ dry_run: true, operation: "publish", price_microdollars: result.cost_micros, estimate_usd_micros: result.cost_micros, plan: result.plan, ...(result.retention_nanos !== undefined ? { retention_usd_nanos: result.retention_nanos } : {}), ...(result.forwards ? { forwards: result.forwards.map(({ retention_nanos, ...f }) => ({ ...f, ...(retention_nanos !== undefined ? { retention_usd_nanos: retention_nanos } : {}) })) } : {}), ...(result.forwards_truncated ? { forwards_truncated: true } : {}), message: result.message }, 200, headers);
  return c.json(result.message, 200, result.duplicate ? { ...headers, "x-duplicate": "1" } : headers);
}

app.get("/file/:id/:name?", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM files WHERE id = ?").bind(c.req.param("id")).first<{ id: string; owner_account_id: string; name: string; type: string; size: number; expires: number; topic: string }>();
  if (!row || !c.env.FILES || row.expires < Math.floor(Date.now() / 1000)) throw new ApiError("not_found", "attachment expired or not found");
  // Downloads are metered like any other request, paid by the topic owner.
  const dlTier = await accountTier(c.env, row.owner_account_id);
  const dlPrice = actionPriceMicros(PRICES, "api_request", dlTier);
  const charge = await accountStub(c.env, row.owner_account_id).charge(dlPrice, `dl:${row.id}:${ulid()}`, null, {});
  if (!charge.ok) {
    if (charge.code === "spend_cap_exceeded") {
      if (charge.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
      throw new ApiError("spend_cap_exceeded", `spend cap reached: ${charge.cap}`, { cap: charge.cap, remaining_usd_micros: charge.remaining });
    }
    throw new ApiError("insufficient_balance", "the topic owner's balance can't cover this download", { required_microdollars: dlPrice, payer: "topic_owner" });
  }
  const inline = servesInline(row.type);
  const headers: Record<string, string> = {
    "content-type": inline ? row.type : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    // Custom emoji never change (a new image is a new file); everything else is private.
    "cache-control": row.topic.endsWith("/emoji") ? "public, max-age=604800, immutable" : "private, max-age=3600",
    "accept-ranges": "bytes",
  };
  // ?w=320|640: an image thumbnail (Cloudflare Images), reserved before transforming and settled once cached.
  const w = Number(c.req.query("w") ?? 0);
  if (w) {
    const thumb = await thumbnail(c.env, row.id, row.type, w, async () => {
      const price = actionPriceMicros(PRICES, "chat_thumbnail", dlTier);
      const ref = `thumb:${row.id}:${w}:${ulid()}`;
      const acct = accountStub(c.env, row.owner_account_id);
      const r = await acct.reserve(price, ref, null, {}, null, "sku=chat_thumbnail");
      if (!r.ok) {
        if (r.code === "spend_cap_exceeded") {
          if (r.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
          throw new ApiError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
        }
        throw new ApiError("insufficient_balance", "the topic owner's balance can't cover a thumbnail", { required_microdollars: price, payer: "topic_owner" });
      }
      return {
        settle: async () => { await acct.settle(ref, price); },
        release: async () => { await acct.release(ref); },
      };
    });
    if (thumb) return new Response(thumb.body, { headers: { ...headers, "content-type": "image/webp", "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(row.name.replace(/\.[^.]*$/, ""))}.webp`, "accept-ranges": "none" } });
  }
  // Range requests let players seek in audio and video.
  const range = parseRange(c.req.header("range"), row.size);
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { "content-range": `bytes */${row.size}` } });
  const obj = await c.env.FILES.get(`att/${row.id}`, range ? { range } : {});
  if (!obj) throw new ApiError("not_found");
  if (!range) return new Response(obj.body, { headers: { ...headers, "content-length": String(obj.size) } });
  return new Response(obj.body, { status: 206, headers: { ...headers, "content-length": String(range.length), "content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}` } });
});

app.post("/", async (c) => {
  if (!(c.req.header("content-type") ?? "").includes("json") && !(await c.req.raw.clone().text()).trim().startsWith("{")) throw new ApiError("bad_request", "POST / expects a JSON message");
  return doPublish(c, await parseJsonPublish(c.req.raw));
});

async function doSubscribe(c: C, topics: string[], format: string): Promise<Response> {
  const p = await principal(c);
  for (const t of topics) if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", t)) throw new ApiError("forbidden", `token lacks subscribe scope for ${t}`);
  for (const t of topics) requireDbaGrant(p, "subscribe", t);
  const url = new URL(c.req.url);
  // id=<message id> polls just that message (an app fetching what a trimmed push left out).
  const id = url.searchParams.get("id") || undefined;
  if (id !== undefined && (id.length > 64 || topics.length !== 1)) throw new ApiError("bad_request", "id takes one message id on one topic");
  const poll = !!id || ["1", "true", "yes"].includes(url.searchParams.get("poll") ?? "");
  const isMcp = c.req.header("x-subetha-mcp-internal") === mcpInternalSecret();
  const params: SubscribeParams = { format: format as SubscribeParams["format"], since: url.searchParams.get("since"), filter: parseFilter(url), caller: callerOf(p), poll, ...(id ? { id } : {}), ...(isMcp ? { transport: "mcp" as const } : {}) };

  if (format === "auth") {
    for (const t of topics) unwrap(await topicStub(c.env, t).checkAuth(params.caller));
    return c.json({ success: true });
  }

  if (poll) {
    const all = (await Promise.all(topics.map(async (t) => unwrap(await topicStub(c.env, t).poll(params))))).flat();
    all.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || (a.id ?? "").localeCompare(b.id ?? ""));
    if (format === "raw") return c.text(all.map((m) => (m.message ?? "").replace(/\n/g, " ")).join("\n") + (all.length ? "\n" : ""));
    if (format === "sse") return new Response(all.map((m) => `id: ${m.id}\ndata: ${JSON.stringify(m)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    return new Response(all.map((m) => JSON.stringify(m) + "\n").join(""), { headers: { "content-type": "application/x-ndjson" } });
  }

  if (format === "ws") {
    if (topics.length !== 1) throw new ApiError("bad_request", "WebSocket subscriptions take one topic");
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw new ApiError("bad_request", "expected a WebSocket upgrade");
  }
  const responses = await Promise.all(topics.map((t) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set("x-subetha-subscribe", JSON.stringify(params));
    headers.set("upgrade", "websocket"); // HTTP streams read the topic over one too (stream.ts)
    return topicStub(c.env, t).fetch(new Request(c.req.url, { headers }));
  }));
  const failed = responses.find((r) => r.status !== 101 && !r.ok);
  if (failed) {
    for (const r of responses) {
      if (r !== failed) {
        r.body?.cancel().catch(() => {});
        try { r.webSocket?.accept(); r.webSocket?.close(1000, "aborted"); } catch { /* ignore */ }
      }
    }
    const text = await failed.text();
    if (text.startsWith("ApiError:")) reviveError(new Error(text));
    throw new ApiError(failed.status === 402 ? "insufficient_balance" : failed.status === 404 ? "not_found" : "forbidden", text);
  }
  if (format === "ws") return responses[0]!;
  return streamTopics(format as StreamFormat, topics.map((topic, i) => ({ topic, socket: responses[i]!.webSocket! })),
    (topic) => ({ id: ulid(), time: Math.floor(Date.now() / 1000), event: "keepalive", topic }) as Envelope);
}

app.all("*", async (c) => {
  const url = new URL(c.req.url);
  let tp = parseTopicPath(url.pathname);
  // A plain GET of a global name is the site's page of that name, unless someone owns the name.
  if (tp && isBareName(tp) && (c.req.method === "GET" || c.req.method === "HEAD") && (RESERVED_NAMES.has(tp.topics[0]!) || !(await nameOwner(c.env, tp.topics[0]!)))) tp = null;
  if (!tp) {
    // HEAD too: link checkers, uptime monitors and crawlers ask for headers only (Hono answers HEAD
    // for app.get routes, but this catch-all sees the raw method).
    if (c.env.ASSETS && (c.req.method === "GET" || c.req.method === "HEAD")) {
      // SubEtha Chat is a single-page app: its permalinks (/chat/@acme/general/<ID>) load /chat/.
      if (isChatPage(url.pathname)) return c.env.ASSETS.fetch(new Request(new URL("/chat/", url), c.req.raw));
      const res = await c.env.ASSETS.fetch(c.req.raw);
      if (res.ok && isImmutableSdkPath(url.pathname)) {
        const h = new Headers(res.headers);
        h.set("cache-control", "public, max-age=31536000, immutable");
        h.set("access-control-allow-origin", "*");
        return new Response(res.body, { status: res.status, headers: h });
      }
      if (res.ok && isDocsIndexPath(url.pathname)) {
        const h = new Headers(res.headers);
        h.set("access-control-allow-origin", "*");
        return new Response(res.body, { status: res.status, headers: h });
      }
      if (res.ok && url.pathname === "/sdk/manifest.json") {
        const h = new Headers(res.headers);
        h.set("cache-control", "public, max-age=300");
        h.set("access-control-allow-origin", "*");
        return new Response(res.body, { status: res.status, headers: h });
      }
      return res;
    }
    throw new ApiError("not_found");
  }
  const method = c.req.method;
  if ((method === "PUT" || method === "POST") && !tp.format) {
    if (tp.topics.length !== 1) throw new ApiError("bad_request", "publish to one topic at a time");
    return doPublish(c, await parseHeaderPublish(c.req.raw, tp.topics[0]!));
  }
  if (method === "GET" && tp.format) return doSubscribe(c, tp.topics, tp.format);
  if (method === "GET" && !tp.format) {
    // ntfy's "publish via GET": /<topic>/publish?message=… is not supported; browsers get the console.
    return c.redirect(`/console/#topic=${encodeURIComponent(tp.topics.join(","))}`, 302);
  }
  throw new ApiError("bad_request", `unsupported method ${method}`);
});

export { actorOf };
export type { Envelope };
