// Control-plane routes for endpoints (verified destinations): list, create, verify, rename and delete.
import { endpointQueries } from "./endpoint-queries.ts";
import { cronlyEndpointProblem } from "./delivery/cronly-webhooks.ts";
import { isTopic, ulid, type Transport } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { randomBase32, randomDigits, sha256Hex, timingSafeEqual } from "./crypto.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { TELEGRAM_BOT_TOKEN_RE } from "./delivery/telegram.ts";
import { matrixHomeserverOrigin } from "./delivery/matrix.ts";
import { chatUrlProblem, isChatFormat, CHAT_FORMATS } from "./delivery/chat-webhooks.ts";
import { subscribe as subscribeEndpoint, createDeviceEndpoint, dbaDevicePrincipal, deleteOwnEndpoint, listDeviceEndpoints } from "./notify.ts";
import { idempotent } from "./idempotency.ts";
import { VERIFY_TTL_MS, NEEDS_CODE, CREATABLE, type EndpointRecord, assertPublicWebhook, validateAddress, requireForwardTarget, requireSubscribableTopic, publicEndpoint, telephonyUnitPrice, sendCode, syncTopicSubscriptions, topicsForEndpoint, removeEndpoint } from "./endpoint-model.ts";
import type { App, PrincipalFn } from "./http.ts";

export function registerEndpointRoutes(app: App, principal: PrincipalFn) {
  // ---------------- endpoints ----------------
  app.get("/v1/endpoints", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device) return listDeviceEndpoints(c, device);
    const id = requireAdmin(p);
    const { results } = await endpointQueries.listForAccount(c.env.DB).bind(id).all<EndpointRecord>();
    return c.json({ endpoints: results.map(publicEndpoint) });
  });

  app.post("/v1/endpoints", async (c) => {
    const p = await principal(c);
    // A devicebasedauth.org device registers only its own webpush endpoint (subetha:notify).
    const device = dbaDevicePrincipal(p);
    if (device) return createDeviceEndpoint(c, device);
    const accountId = requireAdmin(p);
    return await idempotent(c, accountId, async () => {
      const body = (await c.req.json()) as {
        kind?: Transport; address?: string; name?: string; credential_id?: string; format?: string; secret?: unknown;
        bot_token?: unknown; homeserver?: unknown; access_token?: unknown; qos?: unknown; retain?: unknown; topics?: unknown;
      };
      const kind = body.kind!;
      if (!CREATABLE.includes(kind)) throw new ApiError("bad_request", kind === "slack" ? "Slack endpoints are created by installing the Slack app (GET /v1/slack/install)" : `kind must be one of ${CREATABLE.join(", ")}`);
      const address = validateAddress(kind, body.address);
      // Optional: subscribe the endpoint to these topics too (the ones it isn't subscribed to yet).
      let topics: string[] = [];
      if (body.topics !== undefined) {
        if (!Array.isArray(body.topics) || body.topics.length === 0 || body.topics.length > 32 || !body.topics.every((t) => typeof t === "string" && isTopic(t))) throw new ApiError("bad_request", "topics must list 1–32 topics");
        topics = [...new Set(body.topics as string[])];
        for (const t of topics) await requireSubscribableTopic(c.env, accountId, t);
      }
      if (kind === "topic") {
        await requireForwardTarget(c.env, accountId, address);
        if (topics.includes(address)) throw new ApiError("bad_request", "a topic can't forward to itself");
      }
      const withSubscriptions = async (endpointId: string) => {
        if (!topics.length) return {};
        const subscriptions = await subscribeEndpoint(c.env, endpointId, topics, new Set(), accountId);
        for (const s of subscriptions) if (s.created) await audit(c.env, accountId, actorOf(p), "subscription.create", { id: s.id, topic: s.topic });
        return { subscriptions };
      };
      if (kind === "sms" || kind === "voice" || kind === "whatsapp") await telephonyUnitPrice(c.env, accountId, kind, address);
      if (kind === "webhook") assertPublicWebhook(address, c.env.BASE_URL);
      if (body.format === "cronly") {
        if (kind !== "webhook") throw new ApiError("bad_request", "cronly format requires a webhook endpoint");
        const problem = cronlyEndpointProblem(address, body.secret);
        if (problem) throw new ApiError("bad_request", problem);
      } else {
        if (body.secret !== undefined) throw new ApiError("bad_request", "a supplied secret applies only to the cronly preset");
        if (body.format !== undefined && body.format !== "json") {
          if (kind !== "webhook" || !isChatFormat(body.format)) throw new ApiError("bad_request", `format applies to webhook endpoints and must be json, cronly, ${CHAT_FORMATS.join(" or ")}`);
          const problem = chatUrlProblem(body.format, address);
          if (problem) throw new ApiError("bad_request", problem);
        }
      }
      // Web Push endpoints are URLs we POST to as well (the browser's push service).
      if (kind === "webpush") assertPublicWebhook(JSON.parse(address).endpoint, c.env.BASE_URL);
      const now = Date.now();
      const id = `ep_${ulid()}`;
      const config: Record<string, unknown> = { name: body.name ?? "" };
      if (body.bot_token !== undefined) {
        if (kind !== "telegram") throw new ApiError("bad_request", "bot_token applies to telegram endpoints only");
        if (typeof body.bot_token !== "string" || !TELEGRAM_BOT_TOKEN_RE.test(body.bot_token)) throw new ApiError("bad_request", "invalid Telegram bot_token");
        config.bot_token = body.bot_token;
      }
      if (body.homeserver !== undefined || body.access_token !== undefined) {
        if (kind !== "matrix") throw new ApiError("bad_request", "homeserver and access_token apply to matrix endpoints only");
        if (body.homeserver !== undefined) {
          if (typeof body.homeserver !== "string") throw new ApiError("bad_request", "invalid Matrix homeserver URL");
          const origin = matrixHomeserverOrigin(body.homeserver);
          if (!origin) throw new ApiError("bad_request", "Matrix homeserver must be an https:// origin without path, query, or credentials");
          assertPublicWebhook(origin, c.env.BASE_URL);
          config.homeserver = origin;
        }
        if (body.access_token !== undefined) {
          if (typeof body.access_token !== "string" || body.access_token.length < 10 || body.access_token.length > 4096) throw new ApiError("bad_request", "invalid Matrix access_token");
          config.access_token = body.access_token;
        }
      }
      if (body.qos !== undefined || body.retain !== undefined) {
        if (kind !== "mqtt") throw new ApiError("bad_request", "qos and retain apply to mqtt endpoints only");
        if (body.qos !== undefined) {
          if (body.qos !== 0 && body.qos !== 1 && body.qos !== 2) throw new ApiError("bad_request", "mqtt qos must be 0, 1, or 2");
          config.qos = body.qos;
        }
        if (body.retain !== undefined) {
          if (typeof body.retain !== "boolean") throw new ApiError("bad_request", "mqtt retain must be a boolean");
          config.retain = body.retain;
        }
      }
      if (body.credential_id !== undefined) {
        if (kind !== "apns" && kind !== "fcm") throw new ApiError("bad_request", "credential_id applies to apns and fcm endpoints only");
        if (typeof body.credential_id !== "string" || !body.credential_id) throw new ApiError("bad_request", "invalid credential_id");
        const cred = await c.env.DB.prepare("SELECT id FROM push_credentials WHERE id = ? AND account_id = ? AND kind = ?").bind(body.credential_id, accountId, kind).first();
        if (!cred) throw new ApiError("not_found", `no such ${kind} push credential`);
        config.credential_id = body.credential_id;
      }
      // The same push token or subscription registering again (an app does it on every launch)
      // gets its endpoint back, taking the new credential_id and name, rather than a second
      // endpoint that would pay rent and deliver twice.
      if (kind === "apns" || kind === "fcm" || kind === "webpush") {
        const old = await endpointQueries.standaloneDestination(c.env.DB).bind(accountId, kind, address).first<EndpointRecord>();
        if (old) {
          const merged = JSON.stringify({ ...JSON.parse(old.config || "{}"), credential_id: config.credential_id, ...(config.name ? { name: config.name } : {}) });
          if (merged !== old.config) await endpointQueries.updateConfig(c.env.DB).bind(merged, old.id).run();
          return c.json({ ...publicEndpoint({ ...old, config: merged }), ...(await withSubscriptions(old.id)) }, 200);
        }
      }
      let secret: string | undefined;
      if (body.format === "cronly") { config.format = "cronly"; config.secret = body.secret; }
      else if (isChatFormat(body.format)) config.format = body.format;
      else if (kind === "webhook") config.secret = secret = `whsec_${randomBase32(20)}`;
      const code = NEEDS_CODE.includes(kind) ? randomDigits(6) : null;
      const e: EndpointRecord = { id, account_id: accountId, kind, address, config: JSON.stringify(config), verify_code_hash: code ? await sha256Hex(`${id}:${code}`) : null, verify_attempts: 0, verified_at: code ? null : now, created_at: now };
      await endpointQueries.insert(c.env.DB)
        .bind(e.id, e.account_id, e.kind, e.address, e.config, e.verify_code_hash, e.verified_at, e.created_at).run();
      if (code) {
        try {
          await sendCode(c.env, e, code, p);
        } catch (err) {
          await endpointQueries.deleteById(c.env.DB).bind(id).run();
          throw err instanceof ApiError ? err : new ApiError("provider_unavailable", (err as Error).message);
        }
      }
      await audit(c.env, accountId, actorOf(p), "endpoint.create", { id, kind });
      return c.json({ ...publicEndpoint(e), ...(await withSubscriptions(id)), ...(secret ? { secret, note: "Verify X-SubEtha-Signature with this secret. Shown once." } : {}), ...(code ? { note: "A verification code was sent. POST /v1/endpoints/:id/verify {code}." } : {}) }, 201);
    });
  });

  app.post("/v1/endpoints/:id/verify", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const e = await endpointQueries.ownedEndpoint(c.env.DB).bind(c.req.param("id"), accountId).first<EndpointRecord>();
    if (!e) throw new ApiError("not_found");
    if (e.verified_at) return c.json(publicEndpoint(e));
    const { code } = (await c.req.json()) as { code?: string };
    const expired = () => new ApiError("forbidden", "verification expired; delete the endpoint and add it again");
    if (Date.now() - e.created_at > VERIFY_TTL_MS) throw expired();
    // Count the attempt atomically, so parallel guesses can't get past the limit of 5.
    const counted = await endpointQueries.incrementVerifyAttempts(c.env.DB).bind(e.id).run();
    if (!counted.meta.changes) throw expired();
    if (!code || !e.verify_code_hash || !timingSafeEqual(await sha256Hex(`${e.id}:${code}`), e.verify_code_hash)) throw new ApiError("forbidden", "wrong code");
    await endpointQueries.verifyAndClearCode(c.env.DB).bind(Date.now(), e.id).run();
    for (const t of await topicsForEndpoint(c.env, e.id)) await syncTopicSubscriptions(c.env, t);
    await audit(c.env, accountId, actorOf(p), "endpoint.verify", { id: e.id, kind: e.kind });
    return c.json({ ...publicEndpoint(e), verified: true });
  });

  // Rename an endpoint, or (SMS) choose the topic that texts from its number publish to.
  app.patch("/v1/endpoints/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const e = await endpointQueries.ownedEndpoint(c.env.DB).bind(c.req.param("id"), accountId).first<EndpointRecord>();
    if (!e) throw new ApiError("not_found");
    const body = (await c.req.json()) as { name?: unknown; inbound_topic?: unknown; credential_id?: unknown };
    const cfg = JSON.parse(e.config || "{}") as Record<string, unknown>;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.length > 100) throw new ApiError("bad_request", "name must be a string of up to 100 characters");
      cfg.name = body.name;
    }
    if (body.inbound_topic !== undefined) {
      if (e.kind !== "sms" && e.kind !== "whatsapp" && e.kind !== "telegram") throw new ApiError("bad_request", "inbound_topic applies to sms, whatsapp, and telegram endpoints only");
      if (body.inbound_topic === null) delete cfg.inbound_topic;
      else {
        if (typeof body.inbound_topic !== "string" || !isTopic(body.inbound_topic)) throw new ApiError("invalid_topic");
        const meta = await topicStub(c.env, body.inbound_topic).getMeta();
        if (!meta || meta.owner !== accountId) throw new ApiError("forbidden", "inbound_topic must be a topic you own");
        cfg.inbound_topic = body.inbound_topic;
      }
    }
    if (body.credential_id !== undefined) {
      if (e.kind !== "apns" && e.kind !== "fcm") throw new ApiError("bad_request", "credential_id applies to apns and fcm endpoints only");
      if (body.credential_id === null) delete cfg.credential_id;
      else {
        if (typeof body.credential_id !== "string" || !body.credential_id) throw new ApiError("bad_request", "invalid credential_id");
        const cred = await c.env.DB.prepare("SELECT id FROM push_credentials WHERE id = ? AND account_id = ? AND kind = ?").bind(body.credential_id, accountId, e.kind).first();
        if (!cred) throw new ApiError("not_found", `no such ${e.kind} push credential`);
        cfg.credential_id = body.credential_id;
      }
    }
    e.config = JSON.stringify(cfg);
    await endpointQueries.updateConfig(c.env.DB).bind(e.config, e.id).run();
    await audit(c.env, accountId, actorOf(p), "endpoint.update", { id: e.id, ...(body.inbound_topic !== undefined ? { inbound_topic: cfg.inbound_topic ?? null } : {}) });
    return c.json(publicEndpoint(e));
  });

  app.delete("/v1/endpoints/:id", async (c) => {
    const p = await principal(c);
    const id = c.req.param("id");
    const device = dbaDevicePrincipal(p);
    if (device) return deleteOwnEndpoint(c, device, id);
    const accountId = requireAdmin(p);
    if (!(await removeEndpoint(c.env, accountId, id))) throw new ApiError("not_found");
    await audit(c.env, accountId, actorOf(p), "endpoint.delete", { id });
    return c.json({ deleted: true });
  });

}
