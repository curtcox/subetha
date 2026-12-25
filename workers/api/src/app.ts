// HTTP API: ntfy-compatible publish/subscribe plus the /v1 control plane (spec §8, PLAN §7). This
// file holds the middleware, the error handler, the status routes and the order routes are
// registered in; the routes themselves are in *-routes.ts and the other register* modules.
import { refuseSensitiveToAgents, runForAgent } from "./agent-traffic";
import { registerChatRoutes } from "./chat/routes.ts";
import { registerJoinRoutes } from "./chat/join.ts";
import { registerChatLinkRoutes } from "./chat/links.ts";
import { registerChatBridgeRoutes } from "./chat/bridges.ts";
import { registerCommandGrantRoutes } from "./chat/command-grants.ts";
import { registerCommandRoutes } from "./chat/commands.ts";
import { registerIntegrationRoutes } from "./chat/integrations.ts";
import { registerCrossSearchRoute, registerHistoryRoutes } from "./chat/history.ts";
import { registerPersonalFeedRoutes } from "./chat/personal-feeds.ts";
import { registerE2eeRoutes } from "./chat/e2ee.ts";
import { Hono } from "hono";
import { COVERED_REQUEST_HEADERS } from "@subetha/sdk/protocol";
import { PRICES } from "./price-table.ts";
import { createAccount, validateHandle } from "./accounts.ts";
import { authenticate, newTokenSecret } from "./auth.ts";
import { tokenQueries } from "./token-queries.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError, reviveError } from "./errors.ts";
import "./clerk.ts";
import { devFund, payerOf } from "./tally.ts";
import { registerControlRoutes } from "./control.ts";
import { registerIngestRoutes } from "./ingest.ts";
import { DEST_PRICES_KEY, INTL_COUNTRIES, type DestinationPrices } from "./delivery/destinations.ts";
import { registerMcp } from "./mcp.ts";
import { mcpInternalSecret, mcpChallenge, takeMcpPrincipal } from "./mcp-inprocess.ts";
import { registerConnectorRoutes } from "./connector.ts";
import { registerPaymentRoutes } from "./payments.ts";
import { registerKeyRoutes } from "./keys.ts";
import { registerDbaRoutes } from "./dba.ts";
import { registerDbaLinkTerminalRoutes } from "./dba-link-terminal.ts";
import { registerSiteEventRoutes } from "./site-event-producer.ts";
import { registerLeakedKeyRoutes } from "./leaked-keys.ts";
import { registerTransformRoutes } from "./transforms.ts";
import { registerNameRoutes } from "./names.ts";
import { registerAsMeRoutes } from "./as-me.ts";
import { registerGuardedVoiceRoutes } from "./guarded-voice.ts";
import { onlineDecisionsEnabled } from "./dba-online.ts";
import { isGuardedVoiceEnabled } from "./guarded-voice-creds.ts";
import { registerAskRoute } from "./topic-ask.ts";
import { registerDbaSigninRoutes } from "./dba-signin.ts";
import { registerAccountConfirmRoutes } from "./account-confirm.ts";
import { registerAccountMoveRoutes } from "./account-moves.ts";
import { registerClerkLinkRoutes } from "./clerk-link.ts";
import { registerExportRoutes } from "./export.ts";
import { CIRCUIT_KEY, RELAY_CIRCUIT_KEY } from "./cron.ts";
import { principal, type Vars } from "./http.ts";
import { isAssetRequest } from "./site-paths.ts";
import { registerAccountRoutes } from "./account-routes.ts";
import { registerBillingRoutes } from "./billing-routes.ts";
import { registerTokenRoutes } from "./token-routes.ts";
import { registerTopicRoutes } from "./topic-routes.ts";
import { ownReports } from "./report-policy.ts";
import { registerReportRoutes } from "./report-routes.ts";
import { registerReportSettingsRoutes } from "./report-settings-routes.ts";
import { doPublish, registerPublishRoutes } from "./publish-routes.ts";

export const app = new Hono<Vars>();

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
const CORS_ALLOW_HEADERS = [...new Set([
  "authorization", "dpop", "dba-confirmation", "accept", "last-event-id", "if-none-match",
  "x-device-id", "x-device-time", "x-device-nonce", "x-device-signature", "x-device-signed-headers",
  ...COVERED_REQUEST_HEADERS,
])].join(", ");
/** Response headers cross-origin pages (and the devicebasedauth.org frame) may read. */
const CORS_EXPOSE_HEADERS = "X-Cost-Microdollars, X-Balance-Microdollars, x-cost-micros, x-message-id, x-duplicate, retry-after, dpop-nonce, www-authenticate";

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
  // devicebasedauth.org's link checks carry its own JWT, Google Pub/Sub pushes Google's OIDC
  // token, and POST /v1/dba/link verifies an unlinked DBA device credential directly (dba.ts, ingest-google.ts).
  if (path === "/v1/dba/link-status" || (path === "/v1/dba/link" && c.req.method === "POST") || path.startsWith("/v1/ingest/google/")) {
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
// `devicebasedauth.online_decisions` says the same of actions that need one (dba-online.ts).
app.get("/v1/config", (c) => {
  const twilio = !!(c.env.TWILIO_ACCOUNT_SID && c.env.TWILIO_AUTH_TOKEN);
  return c.json({
    environment: c.env.ENVIRONMENT, clerk_publishable_key: c.env.CLERK_PUBLISHABLE_KEY ?? null, clerk_signup_mode: c.env.CLERK_SIGNUP_MODE ?? null, vapid_public_key: c.env.VAPID_PUBLIC_KEY ?? null,
    telephony: { sms: twilio && !!c.env.TWILIO_FROM, voice: twilio && !!c.env.TWILIO_FROM, whatsapp: twilio && !!c.env.TWILIO_WHATSAPP_FROM, guarded_voice: isGuardedVoiceEnabled(c.env) },
    devicebasedauth: { online_decisions: onlineDecisionsEnabled(c.env) },
    version: c.env.CF_VERSION_METADATA?.id.slice(0, 8) || null, reports: ownReports(c.env.PROBLEM_REPORTS),
  });
});

registerAccountRoutes(app);

registerBillingRoutes(app);

registerTokenRoutes(app);

registerTopicRoutes(app);

// Before the routes with a report's number, which "settings" would otherwise be taken for.
registerReportSettingsRoutes(app);
registerReportRoutes(app);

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
registerCommandGrantRoutes(app, principal);
registerIntegrationRoutes(app, principal);
registerHistoryRoutes(app, principal);
registerE2eeRoutes(app, principal);
registerIngestRoutes(app, principal);
registerPaymentRoutes(app, principal);
registerKeyRoutes(app, principal);
registerDbaRoutes(app, principal);
registerDbaLinkTerminalRoutes(app, principal);
registerTransformRoutes(app, principal);
registerAsMeRoutes(app, principal);
registerGuardedVoiceRoutes(app, principal);
registerAskRoute(app, principal);
registerSiteEventRoutes(app as never);
registerLeakedKeyRoutes(app as never);
registerDbaSigninRoutes(app, principal);
registerClerkLinkRoutes(app, principal);
registerAccountConfirmRoutes(app, principal);
registerAccountMoveRoutes(app, principal);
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
  await tokenQueries.insertForNewAccount(c.env.DB).bind(t.id, acct.id, t.hash, "dev", JSON.stringify(["admin"]), Date.now()).run();
  return c.json({ account_id: acct.id, handle: acct.handle, token: t.token }, 201);
});

registerPublishRoutes(app);

