// Output schemas for /mcp's tools (MCP_PLAN.md phase 3). MCP client SDKs validate a successful
// tool's structuredContent against its outputSchema and fail the call on a mismatch, so these say
// what is always there and stay open (no additionalProperties: false, few `required`): the relay
// can add fields without breaking a client. Command tools (cmd__…) get COMMAND_OUTPUT.
type Schema = Record<string, unknown>;

const S = (description: string): Schema => ({ type: "string", description });
const I = (description: string): Schema => ({ type: "integer", description });
const B = (description: string): Schema => ({ type: "boolean", description });
/** A field described but not typed: it may be absent, null or vary, and a wrong type fails the call. */
const D = (description: string): Schema => ({ description });
const obj = (description: string, properties: Record<string, Schema> = {}, required: string[] = []): Schema => ({ type: "object", description, properties, ...(required.length ? { required } : {}) });
const arr = (description: string, items: Schema): Schema => ({ type: "array", description, items });

const message = obj("A stored message", {
  id: S("Message id"), time: I("Unix time it was published"), topic: S("Topic name"), message: S("Message text"),
  title: S("Title"), priority: I("1 (min) to 5 (max)"), tags: arr("Tags", { type: "string" }),
});
const chatMessage = obj("A chat message", {
  id: S("Message id (ULID)"), time: I("Unix time in seconds"), from: D("Who sent it: {account, handle, kind}"),
  message: D("Message text (absent in encrypted rooms: see enc)"), thread: D("The thread's first message id, for replies"),
  reply_count: D("Replies in its thread"),
});
const relayAnswer = (what: string) => obj(`${what} (the relay's answer, as its REST API returns it)`);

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

  chat_workspace_quote: obj("Current handle availability and claim price", { handle: S("Handle"), owned: D("The account already holds the handle"), available: D("The account can claim it"), price_usd_micros: { type: "integer" } }, ["handle", "owned", "available", "price_usd_micros"]),
  chat_create_workspace: relayAnswer("The workspace and its general channel, and in next how to join it"),
  chat_create_invite: relayAnswer("An unfunded invite and its one-time code"),
  chat_create_channel: relayAnswer("The new channel"),
  chat_list_channels: obj("Without a workspace: your workspaces. With one: its channels and your DMs", {
    workspaces: arr("Workspaces you belong to (and, connected with OAuth, joinable ones)", obj("A workspace", { workspace: S("Its handle"), handle: D("Your handle there"), linked: D("Whether you act as a linked member"), joinable: D("Whether you can join it") })),
    channels: arr("Channels you can see", obj("A channel", { name: S("Name without #"), member: D("Whether you are in it"), encrypted: D("Whether it is end-to-end encrypted") })),
    dms: arr("Your direct messages", obj("A DM", { id: S("DM id"), encrypted: D("Whether it is end-to-end encrypted") })),
  }),
  chat_members: obj("Who is in the workspace", { members: arr("Members", obj("A member", { handle: S("Handle"), name: D("Display name"), kind: D("human, bot or agent"), role: D("Role"), agent: D("The agent's label, for agents"), invited_by: D("Who vouched for them") })) }, ["members"]),
  chat_invite: relayAnswer("What the invite is for"),
  chat_join: relayAnswer("Your new membership"),
  chat_link: obj("A request to act as an existing member", { approval_url: S("For the member to open, signed in, within 10 minutes") }),
  chat_unlink: obj("What was unlinked", { workspace: S("Workspace"), unlinked: arr("Link ids ended", { type: "string" }) }, ["workspace", "unlinked"]),
  chat_bridge_pair: obj("A request to approve a chat bridge", { approval_url: S("For the member to open, signed in, within 10 minutes"), verification_code: D("For the member to compare with the bridge's") }),
  chat_bridge_status: obj("Readiness for encrypted rooms, step by step", {
    workspace: S("Workspace"), ready: B("Whether encrypted rooms can be used now"), linked: D("Whether this connection acts as a member"),
    bridge: D("The paired bridge"), rooms: D("Encrypted rooms and whether the bridge holds their keys"), next: D("What to do next"),
  }, ["workspace", "ready"]),
  chat_profile: relayAnswer("Your updated membership"),
  chat_history: obj("A page of messages", { messages: arr("Messages", chatMessage), encrypted_note: S("Present when the room is end-to-end encrypted") }, ["messages"]),
  chat_search: obj("Search results", { results: arr("Matches", obj("A match")), has_more: D("Whether there are more"), cursor: D("Pass as cursor for the next page") }),
  chat_post: relayAnswer("The posted message"),
  chat_reply: relayAnswer("The posted reply"),
  chat_react: relayAnswer("The reaction"),
  chat_follow: relayAnswer("Whether you follow the thread"),
  chat_remind: relayAnswer("The reminder"),
  chat_run_command: relayAnswer("What the command answered"),
  chat_wait_for_mention: obj("The next mention or DM, or timeout: true", {
    timeout: D("True when nothing came in time"), notification: D("The inbox notification"), since: D("Pass as since next time"),
    workspace: D("Workspace"), channel: D("Channel, if any"), dm: D("DM id, if any"), message: D("The message (null if it can't be read)"),
    reply_thread: D("The thread to reply in"),
  }),
};

export const COMMAND_OUTPUT: Schema = relayAnswer("What the command answered");

/** structuredContent for a successful call: always an object, as an outputSchema requires. */
export function structured(data: unknown): Record<string, unknown> {
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : { result: data };
}
