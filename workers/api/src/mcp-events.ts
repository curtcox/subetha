// MCP Events on /mcp (DBA B14 OA4, todo/openai_integration.md §8 there): an MCP client connected
// through devicebasedauth.org (a connector token) subscribes a callback URL to a topic's messages.
// ChatGPT Work, dots and event-triggered scheduled tasks use it to react to SubEtha messages.
//
// A subscription is a webhook endpoint in the `mcp_events` format owned by the connector
// (owner_device `connector:<credential id>`), subscribed to one topic. Its deliveries are the
// ordinary webhook deliveries (priced and charged like any webhook, plus endpoint rent while it
// exists), signed per Standard Webhooks with X-MCP-Subscription-Id, one message per request, at
// most 256 KiB. It is checked with a challenge/echo before it is stored, ends at its expiry unless
// refreshed, and goes when the connector's credential is revoked or the account unlinks DBA.
import { isTopic, ulid, type Envelope } from "@subetha/sdk/protocol";
import { McpError, MCP_ERRORS } from "@subetha/sdk/mcp";
import { audit, autoCreateOwnerFor } from "./accounts.ts";
import { assertPublicWebhook, removeEndpoint, type EndpointRecord } from "./control.ts";
import { attachedCredentialRevoked, requireDbaGrant } from "./dba.ts";
import { topicStub } from "./durable/topic.ts";
import { dbaDevicePrincipal, subscribe, type DbaDevicePrincipal } from "./notify.ts";
import type { Env, Principal } from "./types.ts";
import { newWebhookSecret, signStandardWebhook } from "./vendor/devicebasedauth/standard-webhooks.js";

export const MCP_EVENT_TYPE = "subetha.topic.message";
export const MCP_EVENT_MAX_BYTES = 256 * 1024;
export const MCP_SUB_MIN_TTL_S = 300;
export const MCP_SUB_DEFAULT_TTL_S = 86_400;
export const MCP_SUB_MAX_TTL_S = 7 * 86_400;
/** Subscriptions one connector may hold at once. */
export const MAX_MCP_SUBSCRIPTIONS = 8;
/** Clients are told to refresh this long before the end. */
const REFRESH_MARGIN_S = 3600;
const CHALLENGE_TIMEOUT_MS = 5000;
const SUB_ID = /^msub_[0-9A-Z]{26}$/;

export const MCP_EVENT_CAPABILITY = { subscribe: true, refresh: true } as const;

const EVENT = {
  type: MCP_EVENT_TYPE,
  description: "A message published to a SubEtha topic. Subscribe with filter.topic naming one topic you may subscribe to.",
  filter: { topic: { type: "string", required: true } },
  untrustedData: true,
};

interface McpEventConfig { format: "mcp_events"; name: string; secret: string; subscription_id: string; expires_at: number; status?: { uri: string; idx: number } }

const fail = (message: string, code: string): never => { throw new McpError(MCP_ERRORS.invalidParams, message, { code }); };

/** The connector principal that may use events, or an MCP error saying why not. */
function connectorOf(p: Principal | undefined): DbaDevicePrincipal {
  const device = p ? dbaDevicePrincipal(p) : null;
  if (!device || device.dba.service !== "connector") fail("MCP event subscriptions need a connection through devicebasedauth.org (OAuth)", "events_need_connector");
  return device!;
}

function cleanTtl(ttl: unknown): number {
  if (ttl === undefined || ttl === null) return MCP_SUB_DEFAULT_TTL_S;
  if (!Number.isInteger(ttl) || (ttl as number) < MCP_SUB_MIN_TTL_S || (ttl as number) > MCP_SUB_MAX_TTL_S) fail(`ttl_seconds must be an integer from ${MCP_SUB_MIN_TTL_S} to ${MCP_SUB_MAX_TTL_S}`, "invalid_ttl");
  return ttl as number;
}

function cleanSecret(secret: unknown): { secret: string; generated: boolean } {
  if (secret === undefined || secret === null) return { secret: newWebhookSecret(), generated: true };
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) fail("secret must start with whsec_", "invalid_secret");
  let n = 0;
  try { n = atob((secret as string).slice(6)).length; } catch { fail("secret must be whsec_ followed by base64", "invalid_secret"); }
  if (n < 24 || n > 64) fail("secret must decode to 24–64 bytes", "invalid_secret");
  return { secret: secret as string, generated: false };
}

function cleanUrl(env: Env, value: unknown): string {
  let u: URL;
  try { u = new URL(String(value ?? "")); } catch { return fail("url must be an absolute URL", "invalid_url"); }
  if (u.username || u.password || u.hash || u.href.length > 2048) fail("url cannot contain credentials or a fragment, and is at most 2048 characters", "invalid_url");
  if (u.protocol !== "https:" || u.port) fail("url must use https on the default port", "invalid_url");
  try { assertPublicWebhook(u.href, env.BASE_URL); } catch (e) { fail((e as Error).message, "invalid_url"); }
  return u.href;
}

/** The topic a subscription follows: within the connector's subetha:subscribe grants, and the account's own (it pays for delivery). */
async function cleanTopic(env: Env, p: DbaDevicePrincipal, events: unknown, filter: unknown): Promise<{ topic: string; create: boolean }> {
  if (!Array.isArray(events) || events.length < 1 || events.some((t) => t !== MCP_EVENT_TYPE)) fail(`events must be ["${MCP_EVENT_TYPE}"]`, "invalid_events");
  const topic = (filter as { topic?: unknown } | null | undefined)?.topic;
  if (typeof topic !== "string" || !isTopic(topic)) fail("filter.topic must name one topic", "invalid_topic");
  try { requireDbaGrant(p, "subscribe", topic as string); } catch (e) { fail((e as Error).message, "forbidden"); }
  const meta = await topicStub(env, topic as string).getMeta();
  const own = meta ? meta.owner === p.accountId : (await autoCreateOwnerFor(env, p.accountId, topic as string)) === p.accountId;
  if (!own) fail("event subscriptions are for your own account's topics (the owner pays for delivery)", "forbidden");
  return { topic: topic as string, create: !meta };
}

/** POST the Standard Webhooks-signed challenge; the callback must echo it. Never follows redirects. */
export async function sendChallenge(id: string, url: string, secret: string, now = Date.now()): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = `chl_${ulid()}`;
  const body = JSON.stringify({ type: "mcp.subscription.challenge", subscription_id: id, challenge });
  const signed = await signStandardWebhook({ secret, id: `msg_${ulid()}`, timestamp: Math.floor(now / 1000), body });
  try {
    const r = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(CHALLENGE_TIMEOUT_MS), body,
      headers: { "content-type": "application/json", "user-agent": "SubEtha-MCP-Events/1", "x-mcp-subscription-id": id, ...signed },
    });
    const text = (await r.text()).slice(0, 4097);
    if (r.status < 200 || r.status >= 300) return { ok: false, reason: `callback answered HTTP ${r.status}` };
    if (text.length > 4096) return { ok: false, reason: "challenge response exceeded 4 KiB" };
    let echoed: unknown;
    try { echoed = (JSON.parse(text) as { challenge?: unknown }).challenge; } catch { return { ok: false, reason: "challenge response was not JSON" }; }
    return echoed === challenge ? { ok: true } : { ok: false, reason: "challenge echo did not match" };
  } catch (e) {
    return { ok: false, reason: (e as Error).name === "TimeoutError" ? "callback timed out" : "callback could not be reached" };
  }
}

const view = (e: EndpointRecord, cfg: McpEventConfig, topic: string) => ({
  subscriptionId: cfg.subscription_id, events: [MCP_EVENT_TYPE], filter: { topic }, url: e.address,
  expiresAt: new Date(cfg.expires_at).toISOString(),
  refreshBefore: new Date(Math.max(Date.now(), cfg.expires_at - REFRESH_MARGIN_S * 1000)).toISOString(),
});

async function owned(env: Env, p: DbaDevicePrincipal) {
  const { results } = await env.DB.prepare("SELECT e.*, s.topic AS topic FROM endpoints e LEFT JOIN subscriptions s ON s.endpoint_id = e.id WHERE e.account_id = ? AND e.owner_device = ? AND e.kind = 'webhook'")
    .bind(p.accountId, p.deviceId).all<EndpointRecord & { topic: string | null }>();
  return results.map((r) => ({ e: r, cfg: JSON.parse(r.config || "{}") as McpEventConfig, topic: r.topic ?? "" })).filter((r) => r.cfg.format === "mcp_events");
}

async function find(env: Env, p: DbaDevicePrincipal, id: unknown) {
  if (typeof id !== "string" || !SUB_ID.test(id)) fail("subscriptionId is required", "invalid_subscription_id");
  const hit = (await owned(env, p)).find((r) => r.cfg.subscription_id === id);
  if (!hit) fail("no such subscription of this connection", "not_found");
  return hit!;
}

/** The events/* methods for the MCP server definition. */
export function eventMethods(env: Env, p: Principal | undefined) {
  return {
    "events/list": async () => {
      const c = connectorOf(p);
      return { events: [EVENT], subscriptions: (await owned(env, c)).map((r) => view(r.e, r.cfg, r.topic)) };
    },
    "events/subscribe": async (params: Record<string, unknown>) => {
      const c = connectorOf(p);
      const url = cleanUrl(env, params.url);
      const ttl = cleanTtl(params.ttl_seconds);
      const { secret, generated } = cleanSecret(params.secret);
      const { topic, create } = await cleanTopic(env, c, params.events, params.filter);
      if ((await owned(env, c)).length >= MAX_MCP_SUBSCRIPTIONS) fail(`this connection already has ${MAX_MCP_SUBSCRIPTIONS} event subscriptions; unsubscribe one first`, "too_many_subscriptions");
      const id = `msub_${ulid()}`;
      const challenge = await sendChallenge(id, url, secret);
      if (!challenge.ok) throw new McpError(-32001, `Event callback challenge failed: ${challenge.reason}`, { code: "challenge_failed" });
      const now = Date.now();
      const cfg: McpEventConfig = { format: "mcp_events", name: `MCP events (${c.dba.clientName ?? "connector"})`, secret, subscription_id: id, expires_at: now + ttl * 1000, status: c.dba.status };
      const e: EndpointRecord = { id: `ep_${ulid()}`, account_id: c.accountId, kind: "webhook", address: url, config: JSON.stringify(cfg), verify_code_hash: null, verify_attempts: 0, verified_at: now, created_at: now, owner_device: c.deviceId };
      await env.DB.prepare("INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at, owner_device) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(e.id, e.account_id, e.kind, e.address, e.config, e.verified_at, e.created_at, e.owner_device).run();
      await subscribe(env, e.id, [topic], new Set(create ? [topic] : []), c.accountId);
      await audit(env, c.accountId, `device:${c.deviceId}`, "endpoint.create", { id: e.id, kind: "webhook", via: "mcp events", topic });
      return { ...view(e, cfg, topic), ...(generated ? { secret } : {}) };
    },
    "events/refresh": async (params: Record<string, unknown>) => {
      const c = connectorOf(p);
      const hit = await find(env, c, params.subscriptionId);
      const cfg = { ...hit.cfg, expires_at: Date.now() + cleanTtl(params.ttl_seconds) * 1000 };
      await env.DB.prepare("UPDATE endpoints SET config = ? WHERE id = ?").bind(JSON.stringify(cfg), hit.e.id).run();
      return view(hit.e, cfg, hit.topic);
    },
    "events/unsubscribe": async (params: Record<string, unknown>) => {
      const c = connectorOf(p);
      const hit = await find(env, c, params.subscriptionId);
      await removeEndpoint(env, c.accountId, hit.e.id);
      await audit(env, c.accountId, `device:${c.deviceId}`, "endpoint.delete", { id: hit.e.id, via: "mcp events" });
      return { subscriptionId: hit.cfg.subscription_id, unsubscribed: true };
    },
  };
}

/** Is this endpoint config an MCP Events subscription? */
export const isMcpEvents = (cfg: Record<string, unknown>) => cfg.format === "mcp_events";

/**
 * The request one delivery sends: one message, signed per Standard Webhooks. webhook-id is the
 * message id, the same on every retry, so the receiver can drop duplicates.
 */
export async function mcpEventRequest(url: string, cfg: Record<string, unknown>, topic: string, message: Envelope, now = Date.now()) {
  const data: Record<string, unknown> = {
    topic, id: message.id, title: message.title, message: message.message, priority: message.priority, tags: message.tags, click: message.click, time: message.time,
  };
  const envelope = { type: MCP_EVENT_TYPE, subscription_id: cfg.subscription_id, cursor: message.id, occurred_at: new Date(typeof message.time === "number" ? message.time * 1000 : now).toISOString(), untrusted_data: true, data };
  let body = JSON.stringify(envelope);
  if (new TextEncoder().encode(body).length > MCP_EVENT_MAX_BYTES) {
    body = JSON.stringify({ ...envelope, data: { topic, id: message.id, title: message.title }, truncated: true, ref: { tool: "poll", arguments: { topic } } });
  }
  const id = String(message.id ?? `msg_${ulid()}`);
  const signed = await signStandardWebhook({ secret: String(cfg.secret ?? ""), id, timestamp: Math.floor(now / 1000), body });
  return { method: "POST" as const, url, body, headers: { "content-type": "application/json", "user-agent": "SubEtha-MCP-Events/1", "x-mcp-subscription-id": String(cfg.subscription_id ?? ""), ...signed } };
}

/** Removes MCP event subscriptions that ended, or whose connector credential DBA revoked (daily). */
export async function sweepMcpSubscriptions(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.DB.prepare("SELECT * FROM endpoints WHERE kind = 'webhook' AND owner_device LIKE 'connector:%'").all<EndpointRecord>();
  let n = 0;
  for (const e of results) {
    const cfg = JSON.parse(e.config || "{}") as McpEventConfig;
    if (cfg.format !== "mcp_events") continue;
    let gone = cfg.expires_at <= now;
    if (!gone && cfg.status) gone = await attachedCredentialRevoked(env, cfg.status.uri, cfg.status.idx).catch(() => false);
    if (!gone) continue;
    await removeEndpoint(env, e.account_id, e.id);
    await audit(env, e.account_id, "system", "endpoint.delete", { id: e.id, via: "mcp events", reason: cfg.expires_at <= now ? "expired" : "connector revoked" });
    n++;
  }
  return n;
}

/** Removes the MCP event subscriptions of credentials DBA just said were revoked (POST /v1/dba/events). */
export async function dropRevokedMcpSubscriptions(env: Env, creds: ReadonlyArray<{ status?: { uri?: string; idx?: number } }>): Promise<number> {
  const keys = new Set(creds.map((c) => `${c.status?.uri}#${c.status?.idx}`));
  const { results } = await env.DB.prepare("SELECT * FROM endpoints WHERE kind = 'webhook' AND owner_device LIKE 'connector:%'").all<EndpointRecord>();
  let n = 0;
  for (const e of results) {
    const cfg = JSON.parse(e.config || "{}") as McpEventConfig;
    if (cfg.format !== "mcp_events" || !cfg.status || !keys.has(`${cfg.status.uri}#${cfg.status.idx}`)) continue;
    await removeEndpoint(env, e.account_id, e.id);
    await audit(env, e.account_id, "system", "endpoint.delete", { id: e.id, via: "mcp events", reason: "connector revoked" });
    n++;
  }
  return n;
}
