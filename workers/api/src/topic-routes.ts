// HTTP routes for topics: listing and configuring them, traces, acks and redelivery.
import { endpointQueries } from "./endpoint-queries.ts";
import { parseChatTopic } from "@subetha/sdk/chat";
import { isWorkspace } from "./chat/route-helpers.ts";
import { isTopic } from "@subetha/sdk/protocol";
import { tierFor } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { refuseMoving } from "./account-move-queries.ts";
import { accountTransportsOf, audit, autoCreateOwnerFor, getAccount, recordTopic, validatePolicy } from "./accounts.ts";
import { actorOf, callerOf, isAdmin, requireAccount, requireAdmin, requireTopics, scopeAllows } from "./auth.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError, unwrap } from "./errors.ts";
import type { Principal, TopicMeta, TopicPolicy } from "./types.ts";
import { DEVICE_POLICY_FIELDS, requireDbaGrant } from "./dba.ts";
import { dbaDevicePrincipal } from "./notify.ts";
import { deleteTopic } from "./topic-admin.ts";
import { principal, type App, type C } from "./http.ts";
import { resolveMe } from "./me-topic.ts";
import { checkReportsPolicy } from "./report-policy.ts";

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

/** The topic as it is, for its owner to change, or null when it is theirs to create. Refuses everyone else's. */
export async function ownTopic(c: C, owner: string, name: string): Promise<TopicMeta | null> {
  const existing = await topicStub(c.env, name).getMeta();
  if (existing && existing.owner !== owner) throw new ApiError("forbidden", "topic belongs to another account");
  await refuseChatTopic(c, name, existing);
  await refuseMoving(c.env, name);
  if (!existing && (await autoCreateOwnerFor(c.env, owner, name)) !== owner) throw new ApiError("forbidden", "you can only create topics in your own @handle namespace, secret t_ topics, or global names you own (GET /v1/names/{name})");
  return existing;
}

/** Stores a policy that has passed its checks, creating the topic when there is none. */
export async function saveTopic(c: C, p: Principal, owner: string, name: string, policy: TopicPolicy, existing: TopicMeta | null): Promise<TopicMeta> {
  const acct = await getAccount(c.env, owner);
  const meta: TopicMeta & { tier: string } = { name, owner, policy, created_at: existing?.created_at ?? Date.now(), tier: tierFor(PRICES, acct?.topups_12mo_micros ?? 0) };
  await topicStub(c.env, name).configure(meta, accountTransportsOf(acct));
  await recordTopic(c.env, meta);
  await audit(c.env, owner, actorOf(p), existing ? "topic.update" : "topic.create", { name, policy });
  return meta;
}

export function registerTopicRoutes(app: App) {
  app.get("/v1/topics", async (c) => {
    const p = await principal(c);
    const device = dbaDevicePrincipal(p);
    if (device && device.dba.holdsAny(["topics:setup"])) {
      const { results } = await endpointQueries.topicEndpointCounts(c.env.DB).bind(device.accountId).all();
      const visible = results.filter((r) => device.dba.canRequestOnline("topics:setup", r.name as string));
      return c.json({ topics: visible.map((r) => ({ name: r.name, policy: JSON.parse(r.policy as string), endpoint_subscriptions: Number(r.endpoint_subscriptions ?? 0), created_at: r.created_at })) });
    }
    const id = requireTopics(p);
    const { results } = await endpointQueries.topicEndpointCounts(c.env.DB).bind(id).all();
    return c.json({ topics: results.map((r) => ({ name: r.name, policy: JSON.parse(r.policy as string), endpoint_subscriptions: Number(r.endpoint_subscriptions ?? 0), created_at: r.created_at })) });
  });

  app.get("/v1/topics/:topic{.+}", async (c) => {
    const p = await principal(c);
    const name = await resolveMe(c.env, p, c.req.param("topic"));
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
    const name = await resolveMe(c.env, p, c.req.param("topic"));
    // A DBA device with subetha:topics:setup on this topic may create it and set the fields in
    // DEVICE_POLICY_FIELDS; the rest of an existing policy is kept. Other callers need topics or admin.
    const device = p.kind === "device" && Boolean(p.dba);
    const id = device ? (requireDbaGrant(p, "topics:setup", name), requireAccount(p)) : requireTopics(p);
    if (!isTopic(name)) throw new ApiError("invalid_topic");
    const body = (await c.req.json().catch(() => ({}))) as { policy?: unknown };
    const asked = validatePolicy(body.policy ?? {});
    if (asked.dead_letter !== undefined) asked.dead_letter = await resolveMe(c.env, p, asked.dead_letter);
    const existing = await ownTopic(c, id, name);
    const policy = device ? devicePolicy(asked, existing?.policy) : asked;
    await checkReportsPolicy(name, policy);
    if (policy.dead_letter !== undefined) {
      if (device) requireDbaGrant(p, "topics:setup", policy.dead_letter);
      await checkDeadLetterTopic(c, id, name, policy.dead_letter);
    }
    return c.json(await saveTopic(c, p, id, name, policy, existing), existing ? 200 : 201);
  });

  app.delete("/v1/topics/:topic{.+}", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const name = await resolveMe(c.env, p, c.req.param("topic"));
    if (!isTopic(name)) throw new ApiError("invalid_topic");
    const stub = topicStub(c.env, name);
    const existing = await stub.getMeta();
    if (!existing || existing.owner !== id) throw new ApiError("not_found");
    await refuseChatTopic(c, name, existing);
    await refuseMoving(c.env, name);
    await deleteTopic(c.env, id, name, (w) => c.executionCtx.waitUntil(w));
    await audit(c.env, id, actorOf(p), "topic.delete", { name });
    return c.json({ deleted: true });
  });

  app.get("/v1/traces/:id", async (c) => {
    const p = await principal(c);
    requireAccount(p);
    const topic = await resolveMe(c.env, p, c.req.query("topic"));
    if (!topic || !isTopic(topic)) throw new ApiError("bad_request", "?topic= is required");
    const admin = isAdmin(p);
    if (!admin) {
      if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", topic)) throw new ApiError("forbidden", "token lacks subscribe scope for this topic");
      requireDbaGrant(p, "subscribe", topic);
    }
    const t = unwrap(await topicStub(c.env, topic).getTrace(c.req.param("id"), callerOf(p), admin));
    if (!t) throw new ApiError("not_found");
    return c.json(t);
  });

  app.post("/v1/ack", async (c) => {
    const p = await principal(c);
    const body = (await c.req.json()) as { topic?: string; id?: string; via?: string };
    body.topic = await resolveMe(c.env, p, body.topic);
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
    body.topic = await resolveMe(c.env, p, body.topic);
    if (typeof body.topic !== "string" || !isTopic(body.topic) || typeof body.id !== "string" || !body.id || typeof body.subscription !== "string" || !body.subscription) {
      throw new ApiError("bad_request", "topic, id and subscription are required");
    }
    const r = unwrap(await topicStub(c.env, body.topic).redeliver(body.id.slice(0, 64), body.subscription.slice(0, 64), callerOf(p)));
    c.header("X-Cost-Micros", String(r.cost_micros));
    return c.json(r, 202);
  });
}
