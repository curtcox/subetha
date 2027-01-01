// subetha:notify (PLAN D5): push for devicebasedauth.org devices. With subetha:notify a device
// registers a push endpoint that belongs to it, and subscribes it to topics within its
// subetha:subscribe resources: a static web app (through the DBA frame) its service worker's
// webpush subscription, a native app its APNs device token or FCM registration token.
//
// A DBA device reaches only its own push endpoints through these routes: no other endpoint kind,
// no other endpoint, and no admin route (PATCH, verify and everything else still need admin). The
// endpoint is deleted when the device deletes it, when the device's DBA credential is revoked (seen
// at delivery, by the daily sweep, or when the device is revoked here), when the account unlinks
// DBA, or when the push service says the subscription or token is gone.
import { pushCredentialQueries } from "./push-credentials.ts";
import { deviceQueries } from "./device-queries.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { isTopic, ulid } from "@subetha/sdk/protocol";
import { actionPriceMicros, rentNanos, skuForTransport } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountTier, accountTransportsOf, audit, autoCreateOwnerFor, getAccount, recordTopic } from "./accounts.ts";
import { actorOf } from "./auth.ts";
import { assertPublicWebhook, publicEndpoint, removeEndpoint, syncTopicSubscriptions, validateAddress, type EndpointRecord } from "./endpoint-model.ts";
import { attachedCredentialRevoked, requireDbaGrant, type DbaGrant } from "./dba.ts";
import { topicStub } from "./durable/topic.ts";
import { tokenQueries } from "./token-queries.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal, TopicMeta } from "./types.ts";
import type { C } from "./http.ts";


/** Push endpoints one DBA device, or one token with the notify scope, may own at once (a browser profile normally needs one). */
const MAX_DEVICE_ENDPOINTS = 5;

/** The `owner_device` of a Web Push endpoint that a token with the notify scope made: it goes when the token does. */
export const tokenOwner = (tokenId: string) => `token:${tokenId}`;

/** Refuses one more endpoint to an owner that has as many as it may. */
export async function requireEndpointRoom(env: Env, owner: string, what: string): Promise<void> {
  const owned = await endpointQueries.countDeviceEndpoints(env.DB).bind(owner).first<{ n: number }>();
  if ((owned?.n ?? 0) >= MAX_DEVICE_ENDPOINTS) throw new ApiError("conflict", `this ${what} already has ${MAX_DEVICE_ENDPOINTS} push endpoints; delete one first`);
}
/** Topics one endpoint registration may name. */
const MAX_NOTIFY_TOPICS = 32;

export type DbaDevicePrincipal = Extract<Principal, { kind: "device" }> & { dba: DbaGrant };

/** The principal, when it is a device authenticated with a devicebasedauth.org credential. */
export function dbaDevicePrincipal(p: Principal): DbaDevicePrincipal | null {
  return p.kind === "device" && p.dba ? (p as DbaDevicePrincipal) : null;
}

const dryRun = (c: C) => ["1", "true", "yes"].includes((c.req.header("x-dry-run") ?? c.req.query("dry_run") ?? "").toLowerCase());

/** Endpoint kinds a device may own. */
export const DEVICE_PUSH_KINDS = ["webpush", "apns", "fcm"] as const;
type DevicePushKind = (typeof DEVICE_PUSH_KINDS)[number];

/** What a device-owned push endpoint costs the account: each delivery, and rent while it exists. */
async function quote(env: Env, accountId: string, kind: DevicePushKind) {
  const tier = await accountTier(env, accountId);
  return {
    delivery_usd_micros_per_message: actionPriceMicros(PRICES, skuForTransport(PRICES, kind)!, tier),
    endpoint_rent_usd_micros_per_day: rentNanos(PRICES, "endpoint_day", 1, tier) / 1000,
  };
}

/**
 * Checks that the device may have pushes for this topic (subetha:subscribe and subetha:notify),
 * and that the topic is the account's (the owner pays for delivery). Returns the topic to create,
 * or null when it exists.
 */
async function checkTopic(env: Env, p: DbaDevicePrincipal, topic: unknown): Promise<string | null> {
  if (typeof topic !== "string" || !isTopic(topic)) throw new ApiError("invalid_topic");
  requireDbaGrant(p, "subscribe", topic);
  requireDbaGrant(p, "notify", topic);
  const meta = await topicStub(env, topic).getMeta();
  if (meta) {
    if (meta.owner !== p.accountId) throw new ApiError("forbidden", "push subscriptions are for your own account's topics (the owner pays for delivery)");
    return null;
  }
  if ((await autoCreateOwnerFor(env, p.accountId, topic)) !== p.accountId) throw new ApiError("forbidden", "push subscriptions are for your own account's topics (the owner pays for delivery)");
  return topic;
}

/** Creates a topic in the account's own namespace with the default policy, as a first publish does. */
async function createTopic(env: Env, accountId: string, name: string) {
  const acct = await getAccount(env, accountId);
  const stub = topicStub(env, name);
  if (await stub.getMeta()) return;
  const tier = await accountTier(env, accountId);
  const meta: TopicMeta & { tier: string } = { name, owner: accountId, policy: {}, created_at: Date.now(), tier };
  await stub.configure(meta, accountTransportsOf(acct));
  await recordTopic(env, meta);
}

/** Subscribes the endpoint to each topic it isn't subscribed to yet; `created` marks the new ones. */
export async function subscribe(env: Env, endpointId: string, topics: string[], create: Set<string>, accountId: string) {
  const out: { id: string; topic: string; created: boolean }[] = [];
  for (const topic of topics) {
    if (create.has(topic)) await createTopic(env, accountId, topic);
    const existing = await endpointQueries.subscriptionByEndpointAndTopic(env.DB).bind(endpointId, topic).first<{ id: string }>();
    const id = existing?.id ?? `sub_${ulid()}`;
    if (!existing) {
      await endpointQueries.insertSimpleSubscription(env.DB).bind(id, topic, endpointId, Date.now()).run();
      await syncTopicSubscriptions(env, topic);
    }
    out.push({ id, topic, created: !existing });
  }
  return out;
}

/** GET /v1/endpoints for a DBA device: its own endpoints only. */
export async function listDeviceEndpoints(c: C, p: DbaDevicePrincipal) {
  const { results } = await endpointQueries.deviceEndpoints(c.env.DB).bind(p.accountId, p.deviceId).all<EndpointRecord>();
  const out = [];
  for (const e of results) {
    const subs = await endpointQueries.subscriptionsByEndpoint(c.env.DB).bind(e.id).all<{ id: string; topic: string }>();
    out.push({ ...publicEndpoint(e), subscriptions: subs.results });
  }
  return c.json({ endpoints: out });
}

/**
 * POST /v1/endpoints for a DBA device: { kind: "webpush" | "apns" | "fcm", address, topics, name?,
 * credential_id? } registers (or, for the same address, reuses) a push endpoint owned by the
 * device and subscribes it to `topics`. X-Dry-Run returns what it would cost and changes nothing.
 */
export async function createDeviceEndpoint(c: C, p: DbaDevicePrincipal, parsedBody?: Record<string, unknown>) {
  const body = (parsedBody ?? await c.req.json().catch(() => ({}))) as { kind?: unknown; address?: unknown; topics?: unknown; name?: unknown; credential_id?: unknown };
  if (!DEVICE_PUSH_KINDS.includes(body.kind as DevicePushKind)) throw new ApiError("forbidden", "a devicebasedauth.org device can register only its own webpush, apns or fcm endpoints (subetha:notify)");
  const kind = body.kind as DevicePushKind;
  const address = validateAddress(kind, body.address);
  if (kind === "webpush") assertPublicWebhook(JSON.parse(address).endpoint, c.env.BASE_URL);
  if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 100)) throw new ApiError("bad_request", "name must be a string of up to 100 characters");
  if (body.credential_id !== undefined) {
    if (kind === "webpush" || typeof body.credential_id !== "string") throw new ApiError("bad_request", "credential_id applies to apns and fcm endpoints only");
    const cred = await pushCredentialQueries.ownedIdOfKind(c.env.DB).bind(body.credential_id, p.accountId, kind).first();
    if (!cred) throw new ApiError("not_found", `no such ${kind} push credential`);
  }
  if (!Array.isArray(body.topics) || body.topics.length === 0 || body.topics.length > MAX_NOTIFY_TOPICS) throw new ApiError("bad_request", `topics must list 1–${MAX_NOTIFY_TOPICS} topics`);
  const topics = [...new Set(body.topics as unknown[])] as string[];
  const create = new Set<string>();
  for (const t of topics) { const missing = await checkTopic(c.env, p, t); if (missing) create.add(missing); }
  const price = await quote(c.env, p.accountId, kind);
  if (dryRun(c)) return c.json({ dry_run: true, kind, topics, estimate_usd_micros: 0, ...price }, 200, { "x-cost-micros": "0" });

  const config = JSON.stringify({ name: (body.name as string | undefined) ?? "", ...(body.credential_id ? { credential_id: body.credential_id } : {}) });
  let e = await endpointQueries.deviceDestination(c.env.DB).bind(p.accountId, p.deviceId, kind, address).first<EndpointRecord>();
  const reused = !!e;
  if (e) {
    // Registering again takes the new credential_id and name, as for an account's endpoint.
    const old = JSON.parse(e.config || "{}") as Record<string, unknown>;
    const merged = JSON.stringify({ ...old, credential_id: body.credential_id, ...(body.name ? { name: body.name } : {}) });
    if (merged !== e.config) {
      await endpointQueries.updateConfig(c.env.DB).bind(merged, e.id).run();
      e = { ...e, config: merged };
    }
  } else {
    await requireEndpointRoom(c.env, p.deviceId, "device");
    const now = Date.now();
    e = { id: `ep_${ulid()}`, account_id: p.accountId, kind, address, config, verify_code_hash: null, verify_attempts: 0, verified_at: now, created_at: now, owner_device: p.deviceId };
    await endpointQueries.insertDeviceEndpoint(c.env.DB)
      .bind(e.id, e.account_id, kind, e.address, e.config, e.verified_at, e.created_at, e.owner_device).run();
    await audit(c.env, p.accountId, actorOf(p), "endpoint.create", { id: e.id, kind, via: "subetha:notify", device: p.deviceId });
  }
  const subscriptions = await subscribe(c.env, e.id, topics, create, p.accountId);
  return c.json({ ...publicEndpoint(e), subscriptions, ...price }, reused ? 200 : 201);
}

/** POST /v1/subscriptions for a DBA device: { topic, endpoint_id } on one of its own endpoints. */
export async function createDeviceSubscription(c: C, p: DbaDevicePrincipal, parsedBody?: Record<string, unknown>) {
  const body = (parsedBody ?? await c.req.json().catch(() => ({}))) as { topic?: unknown; endpoint_id?: unknown };
  const ep = await endpointQueries.ownedDeviceEndpointKind(c.env.DB).bind(typeof body.endpoint_id === "string" ? body.endpoint_id : "", p.accountId, p.deviceId).first<{ id: string; kind: DevicePushKind }>();
  if (!ep) throw new ApiError("not_found", "no such endpoint of this device");
  const missing = await checkTopic(c.env, p, body.topic);
  const price = await quote(c.env, p.accountId, ep.kind);
  if (dryRun(c)) return c.json({ dry_run: true, topic: body.topic, endpoint_id: ep.id, estimate_usd_micros: 0, ...price }, 200, { "x-cost-micros": "0" });
  const [sub] = await subscribe(c.env, ep.id, [body.topic as string], new Set(missing ? [missing] : []), p.accountId);
  await audit(c.env, p.accountId, actorOf(p), "subscription.create", { id: sub!.id, topic: sub!.topic, via: "subetha:notify" });
  return c.json({ id: sub!.id, topic: sub!.topic, endpoint_id: ep.id, filter: {}, after_s: 0, min_priority: null, paused: false, ...price }, 201);
}

/** DELETE /v1/endpoints/:id for a DBA device: only an endpoint it owns. */
export async function deleteOwnEndpoint(c: C, p: DbaDevicePrincipal, id: string) {
  const ep = await endpointQueries.ownedDeviceEndpointId(c.env.DB).bind(id, p.accountId, p.deviceId).first();
  if (!ep) throw new ApiError("not_found");
  await removeEndpoint(c.env, p.accountId, id);
  await audit(c.env, p.accountId, actorOf(p), "endpoint.delete", { id, via: "subetha:notify" });
  return c.json({ deleted: true });
}

/** DELETE /v1/subscriptions/:id for a DBA device: only a subscription of an endpoint it owns. */
export async function deleteOwnSubscription(c: C, p: DbaDevicePrincipal, id: string) {
  const row = await endpointQueries.deviceSubscriptionTopic(c.env.DB).bind(id, p.accountId, p.deviceId).first<{ topic: string }>();
  if (!row) throw new ApiError("not_found");
  await endpointQueries.deleteSubscriptionById(c.env.DB).bind(id).run();
  await syncTopicSubscriptions(c.env, row.topic);
  await audit(c.env, p.accountId, actorOf(p), "subscription.delete", { id, topic: row.topic, via: "subetha:notify" });
  return c.json({ deleted: true });
}

/**
 * Deletes the push endpoints owned by one device, or (device null) by every devicebasedauth.org
 * device of the account. Returns how many went.
 */
export async function deleteDeviceEndpoints(env: Env, accountId: string, device: string | null, reason: string): Promise<number> {
  const { results } = device
    ? await endpointQueries.deviceEndpointIds(env.DB).bind(accountId, device).all<{ id: string }>()
    : await endpointQueries.delegatedEndpointIds(env.DB).bind(accountId).all<{ id: string }>();
  for (const r of results) {
    await removeEndpoint(env, accountId, r.id);
    await audit(env, accountId, "system", "endpoint.delete", { id: r.id, via: "subetha:notify", reason });
  }
  return results.length;
}

/**
 * Is the device (or token) that owns an endpoint gone for this account: revoked here, moved to another
 * account, or its latest devicebasedauth.org credential revoked? A revoked credential also revokes
 * the device here, like an attached signing key. When the status list can't be fetched, the device
 * counts as present (delivery goes on; the daily sweep tries again).
 */
export async function ownerDeviceGone(env: Env, accountId: string, device: string): Promise<boolean> {
  if (device.startsWith(tokenOwner(""))) {
    return !(await tokenQueries.inUse(env.DB).bind(device.slice(tokenOwner("").length), accountId, Date.now()).first());
  }
  const row = await deviceQueries.ownerStatusById(env.DB).bind(device).first<{ account_id: string; revoked_at: number | null; dba_status_uri: string | null; dba_status_idx: number | null }>();
  if (!row || row.revoked_at || row.account_id !== accountId) return true;
  if (row.dba_status_uri === null || row.dba_status_idx === null) return false;
  let revoked: boolean;
  try { revoked = await attachedCredentialRevoked(env, row.dba_status_uri, row.dba_status_idx); } catch { return false; }
  if (!revoked) return false;
  const r = await deviceQueries.revokeById(env.DB).bind(Date.now(), device).run();
  if (r.meta.changes) await audit(env, accountId, `device:${device}`, "device.revoke", { id: device, via: "devicebasedauth.org" });
  return true;
}

/** Daily: deletes push endpoints whose owning device is gone (see ownerDeviceGone). */
export async function sweepDeviceEndpoints(env: Env): Promise<number> {
  const { results } = await endpointQueries.notificationOwners(env.DB).all<{ account_id: string; owner_device: string }>();
  let n = 0;
  for (const r of results) {
    if (await ownerDeviceGone(env, r.account_id, r.owner_device)) n += await deleteDeviceEndpoints(env, r.account_id, r.owner_device, "device revoked");
  }
  return n;
}
