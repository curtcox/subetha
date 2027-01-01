// Control-plane routes for endpoints (verified destinations): list, create, verify, rename and delete.
import { pushCredentialQueries } from "./push-credentials.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { cronlyEndpointProblem } from "./delivery/cronly-webhooks.ts";
import { isTopic, ulid, type Transport } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, notifyToken, requireAdmin, requireNotify } from "./auth.ts";
import { randomBase32, randomDigits, sha256Hex, timingSafeEqual } from "./crypto.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { TELEGRAM_BOT_TOKEN_RE } from "./delivery/telegram.ts";
import { matrixHomeserverOrigin } from "./delivery/matrix.ts";
import { chatUrlProblem, isChatFormat, CHAT_FORMATS } from "./delivery/chat-webhooks.ts";
import { subscribe as subscribeEndpoint, createDeviceEndpoint, dbaDevicePrincipal, deleteOwnEndpoint, DEVICE_PUSH_KINDS, listDeviceEndpoints, requireEndpointRoom, tokenOwner } from "./notify.ts";
import { authorizeDbaOnline, authorizeEndpointRouting, parseRawJson, requireEndpointTopicsForInbound, sha256Base64url } from "./dba-online.ts";
import { idempotent } from "./idempotency.ts";
import { VERIFY_TTL_MS, NEEDS_CODE, CREATABLE, type EndpointRecord, assertPublicWebhook, validateAddress, requireForwardTarget, requireSubscribableTopic, publicEndpoint, telephonyUnitPrice, sendCode, syncTopicSubscriptions, topicsForEndpoint, removeEndpoint } from "./endpoint-model.ts";
import type { App, C, PrincipalFn } from "./http.ts";
import { resolveMe, resolveMeList } from "./me-topic.ts";

export function registerEndpointRoutes(app: App, principal: PrincipalFn) {
  /** The endpoint a change names, one of the caller's own, with the request's body as sent. */
  const ownEndpoint = async (c: C) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const accountId = device ? device.accountId : requireAdmin(p);
    const e = await endpointQueries.ownedEndpoint(c.env.DB).bind(c.req.param("id"), accountId).first<EndpointRecord>();
    if (!e) throw new ApiError("not_found");
    return { p, device, accountId, e, rawBody: await c.req.text() };
  };
  // ---------------- endpoints ----------------
  app.get("/v1/endpoints", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device) {
      if (!device.dba.holdsAny(["routing:read"])) return listDeviceEndpoints(c, device);
      const { results } = await endpointQueries.listForAccount(c.env.DB).bind(device.accountId).all<EndpointRecord>();
      const out = [];
      for (const e of results) {
        const subs = (await endpointQueries.subscriptionsByEndpoint(c.env.DB).bind(e.id).all<{ id: string; topic: string }>()).results;
        if (e.owner_device === device.deviceId) {
          out.push({ ...publicEndpoint(e), subscriptions: subs });
        } else {
          const visible = subs.filter((s) => device.dba.allows("routing:read", s.topic));
          if (visible.length) out.push({ ...publicEndpoint(e), subscriptions: visible });
        }
      }
      return c.json({ endpoints: out });
    }
    const id = notifyToken(p)?.accountId ?? requireAdmin(p);
    const { results } = await endpointQueries.listForAccount(c.env.DB).bind(id).all<EndpointRecord>();
    return c.json({ endpoints: results.map(publicEndpoint) });
  });

  app.post("/v1/endpoints", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p), token = notifyToken(p);
    const accountId = device?.accountId ?? token?.accountId ?? requireAdmin(p);
    return await idempotent(c, accountId, async () => {
      const rawBody = await c.req.text();
      const body = parseRawJson<{
        kind?: Transport; address?: string; name?: string; credential_id?: string; format?: string; secret?: unknown;
        bot_token?: unknown; homeserver?: unknown; access_token?: unknown; qos?: unknown; retain?: unknown; topics?: unknown;
      }>(rawBody);
      body.topics = await resolveMeList(c.env, p, body.topics);
      if (body.kind === "topic") body.address = await resolveMe(c.env, p, body.address);
      if (device) {
        const isPushKind = DEVICE_PUSH_KINDS.includes(body.kind as (typeof DEVICE_PUSH_KINDS)[number]);
        const topicsArg = Array.isArray(body.topics) ? body.topics : [];
        const canNotify = isPushKind && topicsArg.length > 0 && topicsArg.every((t) => typeof t === "string" && device.dba.allows("notify", t) && device.dba.allows("subscribe", t));
        if (!device.dba.holdsAny(["routing:write"]) || canNotify) return await createDeviceEndpoint(c, device, body as Record<string, unknown>);
      }
      const kind = body.kind!;
      if (!CREATABLE.includes(kind)) throw new ApiError("bad_request", kind === "slack" ? "Slack endpoints are created by installing the Slack app (GET /v1/slack/install)" : `kind must be one of ${CREATABLE.join(", ")}`);
      if (token && kind !== "webpush") throw new ApiError("forbidden", "a token with the notify scope can register only Web Push for a browser; other endpoints need an admin token");
      const address = validateAddress(kind, body.address);
      // Optional for admins; required (1 topic) for DBA devices so every created endpoint is topic-scoped.
      let topics: string[] = [];
      if (device && body.topics === undefined) throw new ApiError("bad_request", "a devicebasedauth.org device creating an endpoint must name its topic in topics");
      if (body.topics !== undefined) {
        if (!Array.isArray(body.topics) || body.topics.length === 0 || body.topics.length > 32 || !body.topics.every((t) => typeof t === "string" && isTopic(t))) throw new ApiError("bad_request", "topics must list 1–32 topics");
        topics = [...new Set(body.topics as string[])];
        if (device && topics.length !== 1) throw new ApiError("bad_request", "a devicebasedauth.org device creating an endpoint names one topic in topics; add more with POST /v1/subscriptions");
        for (const t of topics) {
          if (token) requireNotify(token, t);
          await requireSubscribableTopic(c.env, accountId, t);
        }
      }
      if (kind === "topic") {
        await requireForwardTarget(c.env, accountId, address);
        if (topics.includes(address)) throw new ApiError("bad_request", "a topic can't forward to itself");
        if (device && !device.dba.canRequestOnline("routing:write", address)) {
          throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for subetha:routing:write on ${address}`, { required_scope: "subetha:routing:write" });
        }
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
        const cred = await pushCredentialQueries.ownedIdOfKind(c.env.DB).bind(body.credential_id, accountId, kind).first();
        if (!cred) throw new ApiError("not_found", `no such ${kind} push credential`);
        config.credential_id = body.credential_id;
      }
      let decisionCost = 0;
      if (device) {
        const onlineTopic = kind === "topic" && !device.dba.allows("routing:write", address) && device.dba.allows("routing:write", topics[0]!) ? address : topics[0]!;
        decisionCost = await authorizeDbaOnline(c, device, "routing:write", onlineTopic, await sha256Base64url(rawBody));
      }
      const costHeaders = decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined;
      // The same push token or subscription registering again (an app does it on every launch)
      // gets its endpoint back, taking the new credential_id and name, rather than a second
      // endpoint that would pay rent and deliver twice.
      if (kind === "apns" || kind === "fcm" || kind === "webpush") {
        // A token shares the account's own endpoint for this browser, or else has one that is its own.
        if (!device && !token) await endpointQueries.adoptFromToken(c.env.DB).bind(accountId, kind, address).run();
        const old = await endpointQueries.standaloneDestination(c.env.DB).bind(accountId, kind, address).first<EndpointRecord>()
          ?? (token && await endpointQueries.deviceDestination(c.env.DB).bind(accountId, tokenOwner(token.tokenId), kind, address).first<EndpointRecord>());
        if (old) {
          const oldTopics = await topicsForEndpoint(c.env, old.id);
          const canEdit = !device || oldTopics.every((t) => device.dba.canRequestOnline("routing:write", t));
          const merged = canEdit ? JSON.stringify({ ...JSON.parse(old.config || "{}"), credential_id: config.credential_id, ...(config.name ? { name: config.name } : {}) }) : old.config;
          if (merged !== old.config) await endpointQueries.updateConfig(c.env.DB).bind(merged, old.id).run();
          // The push service had said it was gone (retireEndpoint); its client says it is back.
          const verified_at = old.verified_at ?? (canEdit ? Date.now() : null);
          if (verified_at !== old.verified_at) {
            await endpointQueries.updateVerifiedAt(c.env.DB).bind(verified_at, old.id).run();
            for (const t of oldTopics) await syncTopicSubscriptions(c.env, t);
          }
          return c.json({ ...publicEndpoint({ ...old, config: merged, verified_at }), ...(await withSubscriptions(old.id)) }, 200, costHeaders);
        }
      }
      let secret: string | undefined;
      if (body.format === "cronly") { config.format = "cronly"; config.secret = body.secret; }
      else if (isChatFormat(body.format)) config.format = body.format;
      else if (kind === "webhook") config.secret = secret = `whsec_${randomBase32(20)}`;
      const code = NEEDS_CODE.includes(kind) ? randomDigits(6) : null;
      const e: EndpointRecord = { id, account_id: accountId, kind, address, config: JSON.stringify(config), verify_code_hash: code ? await sha256Hex(`${id}:${code}`) : null, verify_attempts: 0, verified_at: code ? null : now, created_at: now, owner_device: token ? tokenOwner(token.tokenId) : null };
      if (token) await requireEndpointRoom(c.env, tokenOwner(token.tokenId), "token");
      await endpointQueries.insert(c.env.DB)
        .bind(e.id, e.account_id, e.kind, e.address, e.config, e.verify_code_hash, e.verified_at, e.created_at, e.owner_device).run();
      if (code) {
        try {
          await sendCode(c.env, e, code, p);
        } catch (err) {
          await endpointQueries.deleteById(c.env.DB).bind(id).run();
          throw err instanceof ApiError ? err : new ApiError("provider_unavailable", (err as Error).message);
        }
      }
      await audit(c.env, accountId, actorOf(p), "endpoint.create", { id, kind });
      return c.json({ ...publicEndpoint(e), ...(await withSubscriptions(id)), ...(secret ? { secret, note: "Verify X-SubEtha-Signature with this secret. Shown once." } : {}), ...(code ? { note: "A verification code was sent. POST /v1/endpoints/:id/verify {code}." } : {}) }, 201, costHeaders);
    });
  });

  app.post("/v1/endpoints/:id/verify", async (c) => {
    const { p, device, accountId, e, rawBody } = await ownEndpoint(c);
    const { code } = parseRawJson<{ code?: string }>(rawBody);
    const decisionCost = device ? await authorizeEndpointRouting(c, device, e.id, await sha256Base64url(rawBody)) : 0;
    const costHeaders = decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined;
    if (e.verified_at) return c.json(publicEndpoint(e), 200, costHeaders);
    const expired = () => new ApiError("forbidden", "verification expired; delete the endpoint and add it again");
    if (Date.now() - e.created_at > VERIFY_TTL_MS) throw expired();
    // Count the attempt atomically, so parallel guesses can't get past the limit of 5.
    const counted = await endpointQueries.incrementVerifyAttempts(c.env.DB).bind(e.id).run();
    if (!counted.meta.changes) throw expired();
    if (!code || !e.verify_code_hash || !timingSafeEqual(await sha256Hex(`${e.id}:${code}`), e.verify_code_hash)) throw new ApiError("forbidden", "wrong code");
    await endpointQueries.verifyAndClearCode(c.env.DB).bind(Date.now(), e.id).run();
    for (const t of await topicsForEndpoint(c.env, e.id)) await syncTopicSubscriptions(c.env, t);
    await audit(c.env, accountId, actorOf(p), "endpoint.verify", { id: e.id, kind: e.kind });
    return c.json(publicEndpoint({ ...e, verified_at: Date.now() }), 200, costHeaders);
  });

  // Rename an endpoint, or (SMS) choose the topic that texts from its number publish to.
  app.patch("/v1/endpoints/:id", async (c) => {
    const { p, device, accountId, e, rawBody } = await ownEndpoint(c);
    const body = parseRawJson<{ name?: unknown; inbound_topic?: unknown; credential_id?: unknown }>(rawBody);
    body.inbound_topic = await resolveMe(c.env, p, body.inbound_topic);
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
        const cred = await pushCredentialQueries.ownedIdOfKind(c.env.DB).bind(body.credential_id, accountId, e.kind).first();
        if (!cred) throw new ApiError("not_found", `no such ${e.kind} push credential`);
        cfg.credential_id = body.credential_id;
      }
    }
    let decisionCost = 0;
    if (device) {
      const digest = await sha256Base64url(rawBody);
      if (typeof body.inbound_topic === "string") {
        await requireEndpointTopicsForInbound(c.env, device, e.id, body.inbound_topic);
        decisionCost = await authorizeDbaOnline(c, device, "routing:write", body.inbound_topic, digest);
      } else {
        decisionCost = await authorizeEndpointRouting(c, device, e.id, digest);
      }
    }
    e.config = JSON.stringify(cfg);
    await endpointQueries.updateConfig(c.env.DB).bind(e.config, e.id).run();
    await audit(c.env, accountId, actorOf(p), "endpoint.update", { id: e.id, ...(body.inbound_topic !== undefined ? { inbound_topic: cfg.inbound_topic ?? null } : {}) });
    return c.json(publicEndpoint(e), 200, decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined);
  });

  app.delete("/v1/endpoints/:id", async (c) => {
    const p = await principal(c);
    const id = c.req.param("id");
    const device = dbaDevicePrincipal(p);
    if (device) {
      if (await endpointQueries.ownedDeviceEndpointId(c.env.DB).bind(id, device.accountId, device.deviceId).first()) {
        return deleteOwnEndpoint(c, device, id);
      }
      if (!device.dba.holdsAny(["routing:write"])) throw new ApiError("not_found");
      if (!(await endpointQueries.ownedExists(c.env.DB).bind(id, device.accountId).first())) throw new ApiError("not_found");
      const decisionCost = await authorizeEndpointRouting(c, device, id, await sha256Base64url(""));
      await removeEndpoint(c.env, device.accountId, id);
      await audit(c.env, device.accountId, actorOf(p), "endpoint.delete", { id });
      return c.json({ deleted: true }, 200, decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined);
    }
    const token = notifyToken(p), accountId = token?.accountId ?? requireAdmin(p);
    if (token) {
      const e = await endpointQueries.ownedEndpoint(c.env.DB).bind(id, accountId).first<EndpointRecord>();
      if (!e) throw new ApiError("not_found");
      if (e.owner_device !== tokenOwner(token.tokenId)) throw new ApiError("forbidden", "a token with the notify scope can delete only endpoints it made");
    }
    if (!(await removeEndpoint(c.env, accountId, id))) throw new ApiError("not_found");
    await audit(c.env, accountId, actorOf(p), "endpoint.delete", { id });
    return c.json({ deleted: true });
  });

}
