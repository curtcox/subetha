// Output schemas for /mcp's tools (MCP_PLAN.md phase 3). MCP client SDKs validate a successful
// tool's structuredContent against its outputSchema and fail the call on a mismatch, so these say
// what is always there and stay open (no additionalProperties: false, few `required`): the relay
// can add fields without breaking a client. These are the core's; a profile has its own (mcp-profile.ts).
export type Schema = Record<string, unknown>;

export const S = (description: string): Schema => ({ type: "string", description });
export const I = (description: string): Schema => ({ type: "integer", description });
export const B = (description: string): Schema => ({ type: "boolean", description });
/** A field described but not typed: it may be absent, null or vary, and a wrong type fails the call. */
export const D = (description: string): Schema => ({ description });
export const obj = (description: string, properties: Record<string, Schema> = {}, required: string[] = []): Schema => ({ type: "object", description, properties, ...(required.length ? { required } : {}) });
export const arr = (description: string, items: Schema): Schema => ({ type: "array", description, items });

const message = obj("A stored message", {
  id: S("Message id"), time: I("Unix time it was published"), topic: S("Topic name"), message: S("Message text"),
  title: S("Title"), priority: I("1 (min) to 5 (max)"), tags: arr("Tags", { type: "string" }),
});
export const relayAnswer = (what: string) => obj(`${what} (the relay's answer, as its REST API returns it)`);

export const OUTPUT_SCHEMAS: Record<string, Schema> = {
  publish: obj("The stored message, as subscribers receive it", message.properties as Record<string, Schema>, ["id"]),
  poll: obj("Cached messages, oldest first", { messages: arr("Messages", message) }, ["messages"]),
  wait_for_message: obj("The next message, or timeout: true when none came in time", { message, timeout: B("True when no message arrived") }),
  ask: obj("An answer from the topic's recent messages", {
    answer: { type: ["string", "null"], description: "The answer (null when there was nothing to answer from)" },
    message_ids: arr("Ids of the messages the answer cites", { type: "string" }),
    cost_microdollars: D("What the answer cost"),
  }, ["message_ids"]),
  list_topics: obj("Topics the account owns", { topics: arr("Topics", obj("A topic", { name: S("Topic name"), policy: D("Its policy"), created_at: D("Creation time") })) }, ["topics"]),
  create_topic: relayAnswer("The topic and its policy"),
  get_trace: obj("Message delivery trace, plan, acknowledgement, and delivery summary", {
    id: S("Message id"), ack: D("Acknowledgement details, or null"),
    delivery: D("Delivery summary state and counts"), events: arr("Delivery events", obj("Trace event")),
  }, ["id"]),
  list_endpoints: obj("Alert endpoints visible to the caller (addresses masked)", {
    endpoints: arr("Endpoints", obj("An endpoint", { id: S("Endpoint id"), kind: S("Transport kind"), address: S("Masked address"), verified: B("Whether verified") })),
  }, ["endpoints"]),
  create_endpoint: obj("Created or reused endpoint", { id: S("Endpoint id"), kind: S("Transport kind"), verified: B("Whether verified"), consent: S("SMS and voice, until verified: what the number's owner agrees to by entering the code"), subscriptions: D("Subscriptions added") }, ["id", "kind"]),
  verify_endpoint: obj("Verified endpoint", { id: S("Endpoint id"), verified: B("Verification status") }, ["id", "verified"]),
  update_endpoint: relayAnswer("The updated endpoint"),
  delete_endpoint: obj("Deletion result", { deleted: B("True when deleted") }, ["deleted"]),
  list_subscriptions: obj("Topic-to-endpoint subscriptions visible to the caller", {
    subscriptions: arr("Subscriptions", obj("A subscription", { id: S("Subscription id"), topic: S("Topic name"), endpoint_id: S("Endpoint id"), paused: B("Whether paused") })),
  }, ["subscriptions"]),
  create_subscription: obj("Created subscription", { id: S("Subscription id"), topic: S("Topic name"), endpoint_id: S("Endpoint id"), after_s: I("Escalation delay in seconds"), paused: B("Whether paused") }, ["id", "topic", "endpoint_id"]),
  update_subscription: relayAnswer("The updated subscription"),
  delete_subscription: obj("Deletion result", { deleted: B("True when deleted") }, ["deleted"]),
  list_tokens: obj("API tokens visible to the caller (never secrets)", {
    tokens: arr("Tokens", obj("A token", { id: S("Token id"), scopes: arr("Scopes", { type: "string" }) })),
  }, ["tokens"]),
  create_token: obj("Created token with secret sealed as a compact JWE (never plaintext)", {
    id: S("Token id"), sealed_token: S("Compact JWE (ECDH-ES / A256GCM) sealed to seal_to"), scopes: arr("Scopes", { type: "string" }),
  }, ["id", "sealed_token", "scopes"]),
  get_report_settings: obj("A topic's problem report settings", { topic: S("Topic name"), reports: D("The setting, or null when the topic takes no reports") }, ["topic"]),
  set_report_settings: obj("The settings as they are now", { topic: S("Topic name"), reports: D("The setting, or null when the topic takes no reports") }, ["topic"]),
  revoke_token: obj("Revocation result", { revoked: B("True when revoked") }, ["revoked"]),
  docs_search: obj("Docs entries matching the query, best first", {
    query: S("The query"),
    results: arr("Matches", obj("A docs entry", { id: S("Entry id, e.g. subetha:op/publish"), kind: S("Entry kind"), title: S("Title"), summary: S("One sentence"), url: S("Absolute URL") })),
  }, ["results"]),
  estimate_cost: obj("The delivery plan and price, without sending", {
    dry_run: { type: "boolean", const: true }, operation: D("What was quoted"), price_microdollars: I("What the publish would charge you, in micro-dollars"),
    retention_usd_nanos: D("On your own topics: the storage rent you would also pay, in nano-dollars"),
    plan: { description: "Which transports would deliver it, and their costs" },
    forwards: { description: "The plans of your other topics this one forwards to, whose costs are in the price" },
  }, ["dry_run", "price_microdollars"]),
};

/** structuredContent for a successful call: always an object, as an outputSchema requires. */
export function structured(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : { result: data };
}
