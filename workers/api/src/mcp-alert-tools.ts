// MCP tools for alert setup and diagnostics (^mcp-alert-setup): traces, endpoints, subscriptions,
// and sealed API tokens. Every tool calls the relay's REST API in-process with the caller's own
// principal so every grant, topic-scoping, online DBA gate, and billing rule applies identically.
import { isTopic } from "@subetha/sdk/protocol";
import type { DbaAction } from "./dba.ts";
import type { Args, Call } from "./mcp-call.ts";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_IDEMPOTENT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DELETE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const topicProp = { type: "string", description: "Topic name: @handle/name (@me/name is your own) or t_<26 base32 chars>" };
const enc = encodeURIComponent;

/** A topic's `reports` setting, as report-policy.ts checks it. */
const reportsSetting = {
  type: "object", required: ["keys"], additionalProperties: false,
  description: "Takes sealed problem reports from anyone, paid by the topic's owner. Not with public_read.",
  properties: {
    keys: {
      type: "array", minItems: 1, maxItems: 4, description: "PUBLIC P-256 keys reports may be sealed to: the current one first, then those older releases still use",
      items: { type: "object", required: ["kty", "crv", "x", "y"], additionalProperties: false, properties: { kty: { const: "EC" }, crv: { const: "P-256" }, x: { type: "string" }, y: { type: "string" } } },
    },
    retention_days: { type: "integer", minimum: 1, maximum: 90, description: "Default 30" },
    per_hour: { type: "integer", minimum: 1, maximum: 1000, description: "Reports an hour from one device (default 5)" },
    per_day: { type: "integer", minimum: 1, maximum: 1000, description: "Reports a day from one device (default 20)" },
    address_per_day: { type: "integer", minimum: 1, maximum: 10000, description: "Reports a day from one network address (default 60)" },
    daily_cap_micros: { type: "integer", minimum: 0, description: "The most reports may cost the owner in a UTC day (default 20000, $0.02)" },
  },
};

export interface AlertToolDef {
  name: string;
  title: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  scope: DbaAction;
  thirdParty: readonly string[];
  description: string;
  inputSchema: Record<string, unknown>;
}

export const ALERT_TOOLS: readonly AlertToolDef[] = [
  {
    name: "get_trace",
    title: "Get message trace",
    annotations: READ,
    scope: "subscribe",
    thirdParty: [],
    description: "Inspect a message's delivery plan, per-step outcomes, acknowledgement state, and delivery summary. Non-admin callers see redacted endpoint addresses and provider errors.",
    inputSchema: {
      type: "object",
      required: ["topic", "id"],
      properties: {
        topic: topicProp,
        id: { type: "string", description: "Message id" },
      },
    },
  },
  {
    name: "list_endpoints",
    title: "List endpoints",
    annotations: READ,
    scope: "routing:read",
    thirdParty: [],
    description: "List alert endpoints (addresses masked). For a DBA device or connected client, returns only endpoints bound to topics in its subetha:routing:read grant (plus its own push endpoints).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_endpoint",
    title: "Create endpoint",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    scope: "routing:write",
    thirdParty: [],
    description: "Create an alert endpoint (email, sms, voice, whatsapp, webhook, discord, telegram, matrix, mqtt, webpush, apns, fcm, lxmf, meshtastic, or topic forward). A DBA device or connected client must name one topic in topics and passes an online DBA decision (dba_decision).",
    inputSchema: {
      type: "object",
      required: ["kind", "address"],
      properties: {
        kind: { enum: ["email", "sms", "voice", "whatsapp", "webhook", "discord", "telegram", "matrix", "mqtt", "webpush", "apns", "fcm", "lxmf", "meshtastic", "topic"] },
        address: { type: "string", description: "Destination address (email, E.164 phone, https:// URL, Discord webhook URL, Telegram chat id, Matrix room id, MQTT topic, Web Push JSON, APNs/FCM token, or target topic name)" },
        topics: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32, description: "Topics to subscribe the endpoint to (required: 1 topic for DBA devices/connectors)" },
        name: { type: "string", maxLength: 100 },
        format: { enum: ["json", "cronly", "teams", "google_chat"] },
        secret: { type: "string", description: "Cronly trigger secret (cronly format only)" },
        bot_token: { type: "string", description: "Optional BYO Telegram bot token" },
        homeserver: { type: "string", description: "Optional BYO Matrix homeserver https:// origin" },
        access_token: { type: "string", description: "Optional BYO Matrix access token" },
        qos: { type: "integer", enum: [0, 1, 2] },
        retain: { type: "boolean" },
        credential_id: { type: "string", description: "Optional BYO APNs/FCM push credential id" },
        idempotency_key: { type: "string" },
      },
    },
  },
  {
    name: "verify_endpoint",
    title: "Verify endpoint",
    annotations: WRITE_IDEMPOTENT,
    scope: "routing:write",
    thirdParty: [],
    description: "Verify a pending email, SMS, voice, or WhatsApp endpoint with the 6-digit code sent to its owner. For SMS and voice, first show the number's owner the endpoint's consent text: entering the code agrees to it.",
    inputSchema: {
      type: "object",
      required: ["id", "code"],
      properties: {
        id: { type: "string", description: "Endpoint id (ep_…)" },
        code: { type: "string", pattern: "^[0-9]{6}$", description: "6-digit verification code" },
      },
    },
  },
  {
    name: "update_endpoint",
    title: "Update endpoint",
    annotations: WRITE_IDEMPOTENT,
    scope: "routing:write",
    thirdParty: [],
    description: "Rename an endpoint, set or clear inbound_topic (SMS/WhatsApp/Telegram; non-null asks DBA online), or bind a BYO push credential_id (APNs/FCM).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Endpoint id (ep_…)" },
        name: { type: "string", maxLength: 100 },
        inbound_topic: { type: ["string", "null"], description: "Owned topic to publish inbound replies to, or null to disable" },
        credential_id: { type: ["string", "null"] },
      },
    },
  },
  {
    name: "delete_endpoint",
    title: "Delete endpoint",
    annotations: DELETE,
    scope: "routing:write",
    thirdParty: [],
    description: "Delete an endpoint and its subscriptions. A DBA device or connected client can delete only endpoints used exclusively by topics in its subetha:routing:write grant.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Endpoint id (ep_…)" } },
    },
  },
  {
    name: "list_subscriptions",
    title: "List subscriptions",
    annotations: READ,
    scope: "routing:read",
    thirdParty: [],
    description: "List topic-to-endpoint subscriptions with their filters, escalation delays (after_s), min_priority, and paused state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_subscription",
    title: "Create subscription",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    scope: "routing:write",
    thirdParty: [],
    description: "Subscribe an endpoint to a topic with optional filter, escalation delay (after_s), min_priority, and paused state. For DBA devices/connectors, asks DBA online (dba_decision).",
    inputSchema: {
      type: "object",
      required: ["topic", "endpoint_id"],
      properties: {
        topic: topicProp,
        endpoint_id: { type: "string", description: "Endpoint id (ep_…)" },
        filter: { type: "object", description: "Optional { priority?: number[], tags?: string[], tags_any?: string[] }" },
        after_s: { type: "integer", minimum: 0, maximum: 3600, description: "Escalation delay in seconds (0 = immediate)" },
        min_priority: { type: "integer", minimum: 1, maximum: 5 },
        paused: { type: "boolean" },
      },
    },
  },
  {
    name: "update_subscription",
    title: "Update subscription",
    annotations: WRITE_IDEMPOTENT,
    scope: "routing:write",
    thirdParty: [],
    description: "Update a subscription's filter, escalation delay (after_s), min_priority, or paused state.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Subscription id (sub_…)" },
        filter: { type: "object" },
        after_s: { type: "integer", minimum: 0, maximum: 3600 },
        min_priority: { type: ["integer", "null"] },
        paused: { type: "boolean" },
      },
    },
  },
  {
    name: "delete_subscription",
    title: "Delete subscription",
    annotations: DELETE,
    scope: "routing:write",
    thirdParty: [],
    description: "Delete a subscription immediately (queued escalation steps for it are skipped).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Subscription id (sub_…)" } },
    },
  },
  {
    name: "list_tokens",
    title: "List tokens",
    annotations: READ,
    scope: "tokens:write",
    thirdParty: [],
    description: "List API tokens (never secrets). For a DBA device or connected client, returns only non-admin tokens whose scopes fall within its subetha:tokens:write grant.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_token",
    title: "Create sealed token",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scope: "tokens:write",
    thirdParty: [],
    description: "Create a scoped, daily-capped, expiring publish/subscribe API token (never admin) approved by an owner gate at DBA. Always seals the secret to the caller's P-256 public key (seal_to) as a compact JWE (ECDH-ES/A256GCM) so no MCP result or transcript holds the plaintext token.",
    inputSchema: {
      type: "object",
      required: ["scopes", "seal_to"],
      properties: {
        scopes: { type: "array", items: { type: "string" }, minItems: 1, description: "Publish/subscribe scopes, e.g. [\"publish:@alice/ops\"]" },
        seal_to: { type: "object", description: "Public P-256 EC JWK ({ kty: \"EC\", crv: \"P-256\", x, y }, never \"d\") to seal the token secret to" },
        daily_cap_usd: { type: "number", minimum: 0, description: "Daily spend cap in USD (required for DBA devices/connectors)" },
        expires_in_s: { type: "integer", minimum: 1, description: "Lifetime in seconds (required for DBA devices/connectors)" },
        name: { type: "string", maxLength: 120 },
        total_cap_usd: { type: "number", minimum: 0 },
        transports: { type: "array", items: { type: "string" } },
        deny_transports: { type: "array", items: { type: "string" } },
        origins: { type: "array", items: { type: "string" } },
        ips: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "revoke_token",
    title: "Revoke token",
    annotations: DELETE,
    scope: "tokens:write",
    thirdParty: [],
    description: "Revoke an API token immediately (no gate approval needed). A DBA device or connected client can revoke only non-admin tokens within its grant.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string", description: "Token id" } },
    },
  },
  {
    name: "get_report_settings",
    title: "Get problem report settings",
    annotations: READ,
    scope: "reports:setup",
    thirdParty: [],
    description: "Whether a topic takes problem reports from anyone, and how: its public keys, how long reports are kept and its limits. reports is null when it takes none.",
    inputSchema: { type: "object", required: ["topic"], properties: { topic: topicProp } },
  },
  {
    name: "set_report_settings",
    title: "Set problem report settings",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    scope: "reports:setup",
    thirdParty: [],
    description: "Let anyone send problem reports to a topic, at its owner's expense, or stop (reports: null). Replaces the topic's whole reports setting and leaves the rest of its policy alone. Only the holder of a key's private half can read reports, so never make a key here: `subetha reports init` or its local MCP server (subetha reports mcp TOPIC --setup) makes one on the person's own device, saves it and sets this for you. For DBA devices and connected clients the owner approves every change at devicebasedauth.org; on gate_pending, call again with the same arguments once they have.",
    inputSchema: { type: "object", required: ["topic", "reports"], properties: { topic: topicProp, reports: { anyOf: [reportsSetting, { type: "null" }] } } },
  },
];

const ALERT_TOOL_NAMES = new Set(ALERT_TOOLS.map((t) => t.name));

export const isAlertTool = (name: string): boolean => ALERT_TOOL_NAMES.has(name);

const pick = (a: Args, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (a[k] !== undefined) out[k] = a[k];
  return out;
};

const jsonInit = (method: string, body: unknown, extraHeaders: Record<string, string> = {}): RequestInit => ({
  method,
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...extraHeaders },
});

export async function runAlertTool(name: string, a: Args, call: Call, asJson: (r: Response) => Promise<unknown>): Promise<unknown> {
  switch (name) {
    case "get_trace": {
      const topic = String(a.topic ?? ""), id = String(a.id ?? "");
      if (!isTopic(topic)) throw new Error("invalid topic");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/traces/${enc(id)}?topic=${enc(topic)}`));
    }
    case "list_endpoints":
      return asJson(await call("/v1/endpoints"));
    case "create_endpoint": {
      const body = pick(a, ["kind", "address", "topics", "name", "format", "secret", "bot_token", "homeserver", "access_token", "qos", "retain", "credential_id"]);
      return asJson(await call("/v1/endpoints", jsonInit("POST", body, a.idempotency_key ? { "idempotency-key": String(a.idempotency_key) } : {})));
    }
    case "verify_endpoint": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/endpoints/${enc(id)}/verify`, jsonInit("POST", { code: a.code })));
    }
    case "update_endpoint": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/endpoints/${enc(id)}`, jsonInit("PATCH", pick(a, ["name", "inbound_topic", "credential_id"]))));
    }
    case "delete_endpoint": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/endpoints/${enc(id)}`, { method: "DELETE" }));
    }
    case "list_subscriptions":
      return asJson(await call("/v1/subscriptions"));
    case "create_subscription":
      return asJson(await call("/v1/subscriptions", jsonInit("POST", pick(a, ["topic", "endpoint_id", "filter", "after_s", "min_priority", "paused"]))));
    case "update_subscription": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/subscriptions/${enc(id)}`, jsonInit("PATCH", pick(a, ["filter", "after_s", "min_priority", "paused"]))));
    }
    case "delete_subscription": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/subscriptions/${enc(id)}`, { method: "DELETE" }));
    }
    case "list_tokens":
      return asJson(await call("/v1/tokens"));
    case "create_token": {
      if (!a.seal_to || typeof a.seal_to !== "object") throw new Error("seal_to (P-256 public JWK) is required so no MCP result holds a plaintext token secret");
      return asJson(await call("/v1/tokens", jsonInit("POST", pick(a, ["scopes", "seal_to", "daily_cap_usd", "expires_in_s", "name", "total_cap_usd", "transports", "deny_transports", "origins", "ips"]))));
    }
    case "revoke_token": {
      const id = String(a.id ?? "");
      if (!id) throw new Error("id is required");
      return asJson(await call(`/v1/tokens/${enc(id)}`, { method: "DELETE" }));
    }
    case "get_report_settings":
      return asJson(await call(`/v1/reports/settings?topic=${enc(String(a.topic ?? ""))}`));
    case "set_report_settings":
      return asJson(await call("/v1/reports/settings", jsonInit("PUT", pick(a, ["topic", "reports"]))));
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}
