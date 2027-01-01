// Control-plane routes for subscriptions (topic → endpoint), with their filters.
import { endpointQueries } from "./endpoint-queries.ts";
import { isTopic, ulid, type Transport } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, notifyToken, requireAdmin, requireNotify, scopeAllows } from "./auth.ts";
import { ApiError } from "./errors.ts";
import type { SubscriptionFilter } from "./types.ts";
import { createDeviceSubscription, dbaDevicePrincipal, deleteOwnSubscription } from "./notify.ts";
import { authorizeDbaOnline, authorizeTopicRouting, endpointVisibleToDevice, parseRawJson, sha256Base64url } from "./dba-online.ts";
import { requireSubscribableTopic, syncTopicSubscriptions } from "./endpoint-model.ts";
import type { App, PrincipalFn } from "./http.ts";
import { resolveMe } from "./me-topic.ts";

export function registerSubscriptionRoutes(app: App, principal: PrincipalFn) {
  // ---------------- subscriptions ----------------
  const validateSubFilter = (f: unknown): SubscriptionFilter => {
    if (f === undefined) return {};
    if (typeof f !== "object" || f === null || Array.isArray(f)) throw new ApiError("bad_request", "filter must be an object");
    const obj = f as { priority?: unknown; tags?: unknown; tags_any?: unknown };
    const out: SubscriptionFilter = {};
    if (obj.priority !== undefined) {
      if (!Array.isArray(obj.priority) || !obj.priority.every((n) => Number.isInteger(n) && n >= 1 && n <= 5)) throw new ApiError("bad_request", "filter.priority must be an array of integers 1..5");
      if (obj.priority.length) out.priority = obj.priority;
    }
    if (obj.tags !== undefined) {
      if (!Array.isArray(obj.tags) || obj.tags.length > 32 || !obj.tags.every((t) => typeof t === "string" && t.length > 0 && t.length <= 64)) throw new ApiError("bad_request", "filter.tags must be an array of up to 32 strings");
      if (obj.tags.length) out.tags = obj.tags;
    }
    if (obj.tags_any !== undefined) {
      if (!Array.isArray(obj.tags_any) || obj.tags_any.length > 32 || !obj.tags_any.every((t) => typeof t === "string" && t.length > 0 && t.length <= 64)) throw new ApiError("bad_request", "filter.tags_any must be an array of up to 32 strings");
      if (obj.tags_any.length) out.tags_any = obj.tags_any;
    }
    return out;
  };

  app.get("/v1/subscriptions", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device && !device.dba.holdsAny(["routing:read"])) {
      throw new ApiError("forbidden", "this devicebasedauth.org credential has no grant for subetha:routing:read", { required_scope: "subetha:routing:read" });
    }
    const token = notifyToken(p), accountId = device?.accountId ?? token?.accountId ?? requireAdmin(p);
    const { results } = await endpointQueries.listSubscriptions(c.env.DB).bind(accountId).all();
    const visible = device ? results.filter((r) => device.dba.allows("routing:read", r.topic as string)) : token ? results.filter((r) => scopeAllows(token.scopes, "notify", r.topic as string)) : results;
    return c.json({ subscriptions: visible.map((r) => ({ ...r, filter: JSON.parse(r.filter as string), paused: !!r.paused })) });
  });

  app.post("/v1/subscriptions", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const rawBody = await c.req.text();
    const body = parseRawJson<{ topic?: string; endpoint_id?: string; filter?: SubscriptionFilter; after_s?: number; min_priority?: number; paused?: boolean }>(rawBody);
    body.topic = await resolveMe(c.env, p, body.topic);
    if (device) {
      if (!device.dba.holdsAny(["routing:write"])) return await createDeviceSubscription(c, device, body as Record<string, unknown>);
      if (typeof body.endpoint_id === "string" && typeof body.topic === "string" && device.dba.allows("notify", body.topic) && device.dba.allows("subscribe", body.topic)) {
        const ownEp = await endpointQueries.ownedDeviceEndpointKind(c.env.DB).bind(body.endpoint_id, device.accountId, device.deviceId).first();
        if (ownEp) return await createDeviceSubscription(c, device, body as Record<string, unknown>);
      }
    }
    const token = notifyToken(p), accountId = device?.accountId ?? token?.accountId ?? requireAdmin(p);
    if (!body.topic || !isTopic(body.topic)) throw new ApiError("invalid_topic");
    if (token) requireNotify(token, body.topic);
    await requireSubscribableTopic(c.env, accountId, body.topic);
    const ep = await endpointQueries.ownedDestination(c.env.DB).bind(body.endpoint_id ?? "", accountId).first<{ id: string; kind: string; address: string; owner_device: string | null }>();
    if (!ep || (device && !(await endpointVisibleToDevice(c.env, device, ep.id, ep.owner_device)))) throw new ApiError("not_found", "no such endpoint");
    if (ep.kind === "topic") {
      if (ep.address === body.topic) throw new ApiError("bad_request", "a topic can't forward to itself");
      if (device && !device.dba.canRequestOnline("routing:write", ep.address)) {
        throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for subetha:routing:write on ${ep.address}`, { required_scope: "subetha:routing:write" });
      }
    }
    const after = body.after_s ?? 0;
    if (!Number.isInteger(after) || after < 0 || after > 3600) throw new ApiError("bad_request", "after_s must be 0..3600");
    if (body.min_priority !== undefined && !(Number.isInteger(body.min_priority) && body.min_priority >= 1 && body.min_priority <= 5)) throw new ApiError("bad_request", "min_priority must be 1..5");
    if (body.paused !== undefined && typeof body.paused !== "boolean") throw new ApiError("bad_request", "paused must be a boolean");
    const filter = validateSubFilter(body.filter);
    const paused = !!body.paused;
    let decisionCost = 0;
    if (device) {
      const onlineTopic = ep.kind === "topic" && !device.dba.allows("routing:write", ep.address) && device.dba.allows("routing:write", body.topic) ? ep.address : body.topic;
      decisionCost = await authorizeDbaOnline(c, device, "routing:write", onlineTopic, await sha256Base64url(rawBody));
    }
    const id = `sub_${ulid()}`;
    await endpointQueries.insertSubscription(c.env.DB)
      .bind(id, body.topic, body.endpoint_id, JSON.stringify(filter), after, body.min_priority ?? null, paused ? 1 : 0, Date.now()).run();
    await syncTopicSubscriptions(c.env, body.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.create", { id, topic: body.topic });
    return c.json({ id, topic: body.topic, endpoint_id: body.endpoint_id, filter, after_s: after, min_priority: body.min_priority ?? null, paused }, 201, decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined);
  });

  app.patch("/v1/subscriptions/:id", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    const accountId = device ? device.accountId : requireAdmin(p);
    const id = c.req.param("id");
    const row = await endpointQueries.ownedSubscription(c.env.DB).bind(id, accountId).first<{ id: string; topic: string; endpoint_id: string; filter: string; after_s: number; min_priority: number | null; paused: number; created_at: number; kind: Transport }>();
    if (!row) throw new ApiError("not_found");
    const rawBody = await c.req.text();
    const body = parseRawJson<{ filter?: unknown; after_s?: unknown; min_priority?: unknown; paused?: unknown }>(rawBody);
    let filter = JSON.parse(row.filter) as SubscriptionFilter;
    let after = row.after_s;
    let minPriority = row.min_priority;
    let paused = !!row.paused;
    if (body.filter !== undefined) filter = validateSubFilter(body.filter);
    if (body.after_s !== undefined) {
      if (typeof body.after_s !== "number" || !Number.isInteger(body.after_s) || body.after_s < 0 || body.after_s > 3600) {
        throw new ApiError("bad_request", "after_s must be 0..3600");
      }
      after = body.after_s;
    }
    if (body.min_priority !== undefined) {
      if (body.min_priority === null) minPriority = null;
      else if (typeof body.min_priority === "number" && Number.isInteger(body.min_priority) && body.min_priority >= 1 && body.min_priority <= 5) minPriority = body.min_priority;
      else throw new ApiError("bad_request", "min_priority must be 1..5 or null");
    }
    if (body.paused !== undefined) {
      if (typeof body.paused !== "boolean") throw new ApiError("bad_request", "paused must be a boolean");
      paused = body.paused;
      // An endpoint that stayed behind when its topic moved to another account stays off.
      if (row.paused && !paused) await requireSubscribableTopic(c.env, accountId, row.topic);
    }
    const decisionCost = device ? await authorizeTopicRouting(c, device, row.topic, await sha256Base64url(rawBody)) : 0;
    await endpointQueries.updateSubscription(c.env.DB)
      .bind(JSON.stringify(filter), after, minPriority, paused ? 1 : 0, id).run();
    await syncTopicSubscriptions(c.env, row.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.update", { id, topic: row.topic, after_s: after, min_priority: minPriority, paused });
    return c.json({ id: row.id, topic: row.topic, endpoint_id: row.endpoint_id, kind: row.kind, filter, after_s: after, min_priority: minPriority, paused, created_at: row.created_at }, 200, decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined);
  });

  app.delete("/v1/subscriptions/:id", async (c) => {
    const p = await principal(c);
    const subId = c.req.param("id");
    const device = dbaDevicePrincipal(p);
    if (device) {
      if (await endpointQueries.deviceSubscriptionTopic(c.env.DB).bind(subId, device.accountId, device.deviceId).first()) {
        return deleteOwnSubscription(c, device, subId);
      }
      if (!device.dba.holdsAny(["routing:write"])) throw new ApiError("not_found");
      const row = await endpointQueries.ownedSubscriptionTopic(c.env.DB).bind(subId, device.accountId).first<{ topic: string }>();
      if (!row) throw new ApiError("not_found");
      const decisionCost = await authorizeTopicRouting(c, device, row.topic, await sha256Base64url(""));
      await endpointQueries.deleteSubscriptionById(c.env.DB).bind(subId).run();
      await syncTopicSubscriptions(c.env, row.topic);
      await audit(c.env, device.accountId, actorOf(p), "subscription.delete", { id: subId, topic: row.topic });
      return c.json({ deleted: true }, 200, decisionCost ? { "x-cost-micros": String(decisionCost) } : undefined);
    }
    const token = notifyToken(p), accountId = token?.accountId ?? requireAdmin(p);
    const row = await endpointQueries.ownedSubscriptionTopic(c.env.DB).bind(subId, accountId).first<{ topic: string }>();
    if (!row) throw new ApiError("not_found");
    if (token) requireNotify(token, row.topic);
    await endpointQueries.deleteSubscriptionById(c.env.DB).bind(subId).run();
    await syncTopicSubscriptions(c.env, row.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.delete", { id: subId, topic: row.topic });
    return c.json({ deleted: true });
  });

}
