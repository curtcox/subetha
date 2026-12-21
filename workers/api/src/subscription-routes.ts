// Control-plane routes for subscriptions (topic → endpoint), with their filters.
import { endpointQueries } from "./endpoint-queries.ts";
import { isTopic, ulid, type Transport } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { ApiError } from "./errors.ts";
import type { SubscriptionFilter } from "./types.ts";
import { createDeviceSubscription, dbaDevicePrincipal, deleteOwnSubscription } from "./notify.ts";
import { requireSubscribableTopic, syncTopicSubscriptions } from "./endpoint-model.ts";
import type { App, PrincipalFn } from "./http.ts";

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
    const accountId = requireAdmin(await principal(c));
    const { results } = await endpointQueries.listSubscriptions(c.env.DB).bind(accountId).all();
    return c.json({ subscriptions: results.map((r) => ({ ...r, filter: JSON.parse(r.filter as string), paused: !!r.paused })) });
  });

  app.post("/v1/subscriptions", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device) return createDeviceSubscription(c, device);
    const accountId = requireAdmin(p);
    const body = (await c.req.json()) as { topic?: string; endpoint_id?: string; filter?: SubscriptionFilter; after_s?: number; min_priority?: number; paused?: boolean };
    if (!body.topic || !isTopic(body.topic)) throw new ApiError("invalid_topic");
    await requireSubscribableTopic(c.env, accountId, body.topic);
    const ep = await endpointQueries.ownedDestination(c.env.DB).bind(body.endpoint_id ?? "", accountId).first<{ id: string; kind: string; address: string }>();
    if (!ep) throw new ApiError("not_found", "no such endpoint");
    if (ep.kind === "topic" && ep.address === body.topic) throw new ApiError("bad_request", "a topic can't forward to itself");
    const after = body.after_s ?? 0;
    if (!Number.isInteger(after) || after < 0 || after > 3600) throw new ApiError("bad_request", "after_s must be 0..3600");
    if (body.min_priority !== undefined && !(Number.isInteger(body.min_priority) && body.min_priority >= 1 && body.min_priority <= 5)) throw new ApiError("bad_request", "min_priority must be 1..5");
    if (body.paused !== undefined && typeof body.paused !== "boolean") throw new ApiError("bad_request", "paused must be a boolean");
    const filter = validateSubFilter(body.filter);
    const paused = !!body.paused;
    const id = `sub_${ulid()}`;
    await c.env.DB.prepare("INSERT INTO subscriptions (id, topic, endpoint_id, filter, after_s, min_priority, paused, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(id, body.topic, body.endpoint_id, JSON.stringify(filter), after, body.min_priority ?? null, paused ? 1 : 0, Date.now()).run();
    await syncTopicSubscriptions(c.env, body.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.create", { id, topic: body.topic });
    return c.json({ id, topic: body.topic, endpoint_id: body.endpoint_id, filter, after_s: after, min_priority: body.min_priority ?? null, paused }, 201);
  });

  app.patch("/v1/subscriptions/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const id = c.req.param("id");
    const row = await endpointQueries.ownedSubscription(c.env.DB).bind(id, accountId).first<{ id: string; topic: string; endpoint_id: string; filter: string; after_s: number; min_priority: number | null; paused: number; created_at: number; kind: Transport }>();
    if (!row) throw new ApiError("not_found");
    const body = (await c.req.json()) as { filter?: unknown; after_s?: unknown; min_priority?: unknown; paused?: unknown };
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
    }
    await c.env.DB.prepare("UPDATE subscriptions SET filter = ?, after_s = ?, min_priority = ?, paused = ? WHERE id = ?")
      .bind(JSON.stringify(filter), after, minPriority, paused ? 1 : 0, id).run();
    await syncTopicSubscriptions(c.env, row.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.update", { id, topic: row.topic, after_s: after, min_priority: minPriority, paused });
    return c.json({ id: row.id, topic: row.topic, endpoint_id: row.endpoint_id, kind: row.kind, filter, after_s: after, min_priority: minPriority, paused, created_at: row.created_at });
  });

  app.delete("/v1/subscriptions/:id", async (c) => {
    const p = await principal(c);
    const subId = c.req.param("id");
    const device = dbaDevicePrincipal(p);
    if (device) return deleteOwnSubscription(c, device, subId);
    const accountId = requireAdmin(p);
    const row = await endpointQueries.ownedSubscriptionTopic(c.env.DB).bind(subId, accountId).first<{ topic: string }>();
    if (!row) throw new ApiError("not_found");
    await c.env.DB.prepare("DELETE FROM subscriptions WHERE id = ?").bind(subId).run();
    await syncTopicSubscriptions(c.env, row.topic);
    await audit(c.env, accountId, actorOf(p), "subscription.delete", { id: subId, topic: row.topic });
    return c.json({ deleted: true });
  });

}
