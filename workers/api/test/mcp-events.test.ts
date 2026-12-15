// MCP Events on /mcp (mcp-events.ts; DBA B14 OA4): a devicebasedauth.org connector subscribes a
// callback to a topic's messages, proven by a challenge/echo, delivered per Standard Webhooks.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { processJob } from "../src/delivery/consumer.ts";
import { dropRevokedMcpSubscriptions, MCP_EVENT_TYPE, sweepMcpSubscriptions } from "../src/mcp-events.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { verifyStandardWebhook } from "../src/vendor/devicebasedauth/standard-webhooks.js";
import { dbaConnector, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

const CALLBACK = "https://hooks.example.net/mcp-events";
type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string; data?: { code?: string } } };
const rpc = async (token: string, method: string, params: Record<string, unknown> = {}) =>
  (await (await SELF.fetch(`${BASE}/mcp`, { method: "POST", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as Rpc;

/** A callback that echoes challenges (or answers `answer`) and records each request. */
function callback(answer?: (body: Record<string, unknown>) => Response) {
  const seen: { headers: Headers; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(CALLBACK)) return realFetch(input, init);
    const body = String(init.body);
    seen.push({ headers: new Headers(init.headers), body });
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (answer) return answer(parsed);
    return parsed.type === "mcp.subscription.challenge" ? Response.json({ challenge: parsed.challenge }) : new Response(null, { status: 204 });
  });
  return seen;
}

async function setup(handle: string, resources = [`@${handle}/agent*`]) {
  const a = await bootstrap(handle, 1);
  const connector = await dbaConnector(await linkDba(a.account_id), { grants: [{ actions: ["subetha:subscribe"], resources }] });
  return { a, connector, topic: `@${handle}/agent-out` };
}

const job = (topic: string, owner: string, endpoint: string, message: Record<string, unknown>): DeliveryJob =>
  ({ topic, owner, message: { topic, id: `m_${crypto.randomUUID()}`, ...message } as DeliveryJob["message"], sub: { id: `test_${endpoint}`, transport: "webhook", endpoint }, reservation: { ref: `dlv:${crypto.randomUUID()}`, micros: 10_000 }, attempt: 0 });

const endpointOf = async (accountId: string) => (await E.DB.prepare("SELECT id, config FROM endpoints WHERE account_id = ? AND owner_device LIKE 'connector:%'").bind(accountId).first<{ id: string; config: string }>());

describe("MCP Events", () => {
  it("advertise events, subscribe after the challenge echo, deliver signed messages, refresh and unsubscribe", async () => {
    const { a, connector, topic } = await setup("mcpev");
    const discover = await rpc(connector.token, "server/discover");
    expect((discover.result!.capabilities as Record<string, unknown>).events).toEqual({ subscribe: true, refresh: true });
    const listed = await rpc(connector.token, "events/list");
    expect(listed.result).toMatchObject({ events: [{ type: MCP_EVENT_TYPE, untrustedData: true }], subscriptions: [] });

    const seen = callback();
    const sub = await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic }, ttl_seconds: 3600 });
    expect(sub.error).toBeUndefined();
    const result = sub.result as { subscriptionId: string; secret: string; expiresAt: string; refreshBefore: string; filter: { topic: string } };
    expect(result.subscriptionId).toMatch(/^msub_/);
    expect(result.secret).toMatch(/^whsec_/);
    expect(result.filter.topic).toBe(topic);
    // The challenge was signed with the secret the subscriber got.
    expect(seen).toHaveLength(1);
    expect((await verifyStandardWebhook(seen[0]!.headers, seen[0]!.body, result.secret)).ok).toBe(true);
    expect(seen[0]!.headers.get("x-mcp-subscription-id")).toBe(result.subscriptionId);

    // The topic subscription exists, and the account sees the endpoint (secret hidden).
    const sub_rows = await E.DB.prepare("SELECT topic FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.account_id = ?").bind(a.account_id).all<{ topic: string }>();
    expect(sub_rows.results.map((r) => r.topic)).toEqual([topic]);
    const endpoints = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) })).json()) as { endpoints: Record<string, unknown>[] };
    expect(endpoints.endpoints).toContainEqual(expect.objectContaining({ kind: "webhook", format: "mcp_events" }));
    expect(JSON.stringify(endpoints)).not.toContain(result.secret);

    // A delivery: one message, Standard Webhooks-signed, the message id as webhook-id.
    const ep = (await endpointOf(a.account_id))!;
    const j = job(topic, a.account_id, ep.id, { title: "Door", message: "opened", priority: 4 });
    expect(await processJob(j, E)).toBe("delivered");
    const delivery = seen[1]!;
    expect((await verifyStandardWebhook(delivery.headers, delivery.body, result.secret)).ok).toBe(true);
    expect(delivery.headers.get("webhook-id")).toBe(j.message.id);
    expect(JSON.parse(delivery.body)).toMatchObject({ type: MCP_EVENT_TYPE, subscription_id: result.subscriptionId, untrusted_data: true, data: { topic, title: "Door", message: "opened", priority: 4 } });

    const refreshed = await rpc(connector.token, "events/refresh", { subscriptionId: result.subscriptionId, ttl_seconds: 86_400 });
    expect(Date.parse((refreshed.result as { expiresAt: string }).expiresAt)).toBeGreaterThan(Date.parse(result.expiresAt));
    expect(((await rpc(connector.token, "events/list")).result!.subscriptions as unknown[])).toHaveLength(1);

    expect((await rpc(connector.token, "events/unsubscribe", { subscriptionId: result.subscriptionId })).result).toEqual(expect.objectContaining({ unsubscribed: true }));
    expect(await endpointOf(a.account_id)).toBeNull();
  });

  it("refuse a failed challenge, a private or http url, a topic outside the grants, and API tokens", async () => {
    const { a, connector, topic } = await setup("mcpevno");
    callback(() => Response.json({ challenge: "wrong" }));
    const bad = await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic } });
    expect(bad.error?.data?.code).toBe("challenge_failed");
    expect(await endpointOf(a.account_id)).toBeNull();
    for (const url of ["http://hooks.example.net/x", "https://127.0.0.1/x", "https://localhost/x"]) {
      expect((await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url, filter: { topic } })).error?.data?.code).toBe("invalid_url");
    }
    expect((await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic: "@mcpevno/other" } })).error?.data?.code).toBe("forbidden");
    expect((await rpc(connector.token, "events/subscribe", { events: ["nope"], url: CALLBACK, filter: { topic } })).error?.data?.code).toBe("invalid_events");
    expect((await rpc(a.token, "events/list")).error?.data?.code).toBe("events_need_connector");
  });

  it("end at expiry, and go when DBA revokes the connector", async () => {
    const { a, connector, topic } = await setup("mcpevend");
    callback();
    await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic }, ttl_seconds: 300 });
    const ep = (await endpointOf(a.account_id))!;
    // Delivery after the end removes it.
    await E.DB.prepare("UPDATE endpoints SET config = json_set(config, '$.expires_at', 1) WHERE id = ?").bind(ep.id).run();
    expect(await processJob(job(topic, a.account_id, ep.id, { message: "late" }), E)).toBe("failed");
    expect(await endpointOf(a.account_id)).toBeNull();

    // The daily sweep removes ended ones; a pushed revocation removes the connector's.
    await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic } });
    expect(await sweepMcpSubscriptions(E, Date.now() + 8 * 86_400_000)).toBe(1);
    await rpc(connector.token, "events/subscribe", { events: [MCP_EVENT_TYPE], url: CALLBACK, filter: { topic } });
    const status = (JSON.parse((await endpointOf(a.account_id))!.config) as { status: { uri: string; idx: number } }).status;
    expect(await dropRevokedMcpSubscriptions(E, [{ status }])).toBe(1);
    expect(await endpointOf(a.account_id)).toBeNull();
  });
});
