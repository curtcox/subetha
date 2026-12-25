import type { DomainProofDO } from './domain-proof.ts';
import type { Envelope, RouteMode, Transport } from "@subetha/sdk/protocol";
import type { AccountDO } from "./durable/account.ts";
import type { DbaGrant } from "./dba.ts";
import type { TopicDO } from "./durable/topic.ts";
import type { WorkspaceDO } from "./durable/workspace.ts";
import type { SearchDO } from "./durable/search.ts";
import type { PlannedDelivery, QueuedSubscription, TopicPolicy } from "./model.ts";

export type { PlannedDelivery, QueuedSubscription, SubscriptionFilter, TopicPolicy } from "./model.ts";

export interface Env {
  ENVIRONMENT: "local" | "staging" | "production";
  BASE_URL: string;
  /** Optional operator label returned on `GET /v1/prices` (defaults to `pricing/costs.yaml`'s `operator`). */
  OPERATOR_NAME?: string;
  /** Optional platform label returned on `GET /v1/prices` (defaults to `pricing/costs.yaml`'s `platform`). */
  PLATFORM_NAME?: string;
  /** Explicit local-only transport for the Cronly webhook preset. */
  LOCAL_CRONLY_ORIGIN?: string;
  /** Local mode only: a fake Teams/Google Chat receiver (delivery/chat-webhooks.ts chatTransportUrl). */
  LOCAL_CHAT_ORIGIN?: string;
  /** Optional independent P-256 keyring for shared site events (docs/site-events.md). */
  SITE_EVENT_KEYS?: string;
  /** devicebasedauth.org API key (scope events:issue) of the subetha.us audience owner; enables site-event producers. */
  DBA_EVENTS_KEY?: string;
  /** devicebasedauth.org API key (scope authorize) of the subetha.us audience owner; enables online DBA decisions. */
  DBA_API_KEY?: string;
  DBA_DOMAIN_PROOF_KEY?: string;
  /** Comma-separated devicebasedauth.org account ids (public) that may register this audience there. */
  DBA_AUDIENCE_ACCOUNTS?: string;
  DOMAIN_PROOFS: DurableObjectNamespace<DomainProofDO>;
  /** Rent billing period in days (default 7; tests use 1). */
  RENT_PERIOD_DAYS?: string;
  /** Minimum rent bill (µ$) before extending a billing cycle past RENT_PERIOD_DAYS (default 100; 0 disables). */
  RENT_MIN_BILL_MICROS?: string;
  DB: D1Database;
  CACHE: KVNamespace;
  FILES?: R2Bucket;
  /** Cloudflare Images: thumbnails of chat image attachments (chat/media.ts). */
  IMAGES?: ImagesBinding;
  /** "on" lets the relay fetch link previews; otherwise the operator layer forbids link_unfurl. */
  CHAT_LINK_UNFURL?: string;
  /** X-Operator-Token secret for operator endpoints (chat policy, metering, circuit breakers). */
  CHAT_OPERATOR_TOKEN?: string;
  /** Optional daily relay metered spend cap (µ$, PRINCIPLES.md §4.3.1); daily cron trips circuit:relay when exceeded. */
  RELAY_DAILY_COST_CAP_MICROS?: string;
  /** Seconds each isolate caches the operator's chat policy (default 10). */
  CHAT_POLICY_TTL_S?: string;
  /** Chat abuse limits (src/chat/limits.ts); unset keeps the defaults. */
  CHAT_RATE_PER_MIN?: string; CHAT_RATE_BURST?: string; CHAT_BOT_RATE_PER_MIN?: string; CHAT_BOT_RATE_BURST?: string;
  CHAT_MAX_MENTIONS?: string; CHAT_BROAD_MENTIONS_PER_HOUR?: string; CHAT_DMS_PER_DAY?: string; CHAT_INVITES_PER_DAY?: string; CHAT_OPEN_INVITES?: string;
  /** Nightly D1 backups (backup.ts); a separate private bucket. */
  BACKUPS?: R2Bucket;
  BACKUP_RETENTION_DAYS?: string;
  TOPIC: DurableObjectNamespace<TopicDO>;
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  /** Per-workspace chat search index (durable/search.ts). */
  SEARCH: DurableObjectNamespace<SearchDO>;
  ACCOUNT: DurableObjectNamespace<AccountDO>;
  DELIVERY?: Queue<DeliveryJob>;
  ASSETS?: Fetcher;
  RL_AUTH?: RateLimit;
  RL_ANON?: RateLimit;
  /** Usage metering & cost telemetry (PLAN §7). */
  ANALYTICS?: AnalyticsEngineDataset;
  // External sign-in provider (default: "clerk"; signin-provider.ts)
  SIGNIN_PROVIDER?: string;
  /** Which deployment this is, for problem reports. */
  CF_VERSION_METADATA?: { id: string; tag?: string };
  /** Where people report problems with this relay (REPORTS_PLAN.md): JSON `{ topic, key, days? }`. Unset: no button. */
  PROBLEM_REPORTS?: string;
  // Clerk
  CLERK_ISSUER?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  /** Display hint only: Clerk enforces this mode in its production instance. */
  CLERK_SIGNUP_MODE?: "public" | "restricted" | "waitlist";
  CLERK_JWKS_URL?: string;
  CLERK_JWKS?: string; // inline JWKS JSON (local/test)
  CLERK_AUTHORIZED_PARTIES?: string; // comma-separated
  CLERK_WEBHOOK_SECRET?: string; // Svix signing secret (whsec_…)
  // OAuth resource server (MCP): RFC 7662 introspection of opaque access tokens (oauth.ts)
  OAUTH_INTROSPECTION_URL?: string; // default ${CLERK_ISSUER}/oauth/token_info
  OAUTH_CLIENT_ID?: string;
  OAUTH_CLIENT_SECRET?: string;
  // Money (tally)
  /** tally, the shared ledger (src/tally.ts): a service binding, else HTTPS to TALLY_ORIGIN. */
  TALLY?: Fetcher;
  TALLY_ORIGIN?: string;
  /** Workers AI, for semantic chat search (durable/search-semantic.ts). Absent: the relay doesn't offer it. */
  AI?: import("./durable/search-semantic.ts").Embedder;
  /** "on": accounts may sell global topic names to each other (names.ts). Anything else: subetha.us sells, nobody resells. */
  NAME_RESALE?: string;
  /** tally service key for subetha (`tly_subetha_…`). Without it paid work fails closed. */
  TALLY_KEY?: string;
  /** Optional R2 S3 API credentials for direct presigned large-media PUT URLs. */
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  // Local development only
  DEV_BOOTSTRAP_SECRET?: string;
  // Delivery providers (secrets)
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  SLACK_BOT_TOKEN?: string;
  SLACK_SIGNING_SECRET?: string;
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_FROM?: string;
  TWILIO_WHATSAPP_FROM?: string;
  /** Twilio REST base URL (default https://api.twilio.com); local E2E tests point it at a mock. */
  TWILIO_API_BASE?: string;
  EMAIL_FROM?: string;
  SES_ACCESS_KEY_ID?: string;
  SES_SECRET_ACCESS_KEY?: string;
  SES_REGION?: string;
  EMAIL?: SendEmail;
  FCM_SERVICE_ACCOUNT?: string; // JSON
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_TOPIC?: string;
  APNS_ENDPOINT?: string; // default https://api.push.apple.com (needs HTTP/2; see docs)
  APNS_SANDBOX_ENDPOINT?: string; // default https://api.sandbox.push.apple.com (for BYO sandbox APNs creds)
  APNS_RELAY_SECRET?: string; // sent as x-relay-secret when APNS_ENDPOINT is gateways/apns-relay
  LXMF_GATEWAY_URL?: string;
  LXMF_GATEWAY_SECRET?: string;
  MQTT_GATEWAY_URL?: string;
  MQTT_GATEWAY_SECRET?: string;
  MESHTASTIC_GATEWAY_URL?: string;
  MESHTASTIC_GATEWAY_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** Telegram Bot API base URL (default https://api.telegram.org); tests can override. */
  TELEGRAM_API_BASE?: string;
  MATRIX_HOMESERVER_URL?: string;
  MATRIX_ACCESS_TOKEN?: string;
  SLACK_CLIENT_ID?: string;
  SLACK_CLIENT_SECRET?: string;
  INBOUND_EMAIL_DOMAIN?: string; // in.subetha.us
  // devicebasedauth.org (dba.ts): issuer (default https://devicebasedauth.org); DBA_JWKS stands in
  // for its JWKS in local development and tests only; DBA_STATUS_TTL caps status-list caching (s).
  DBA_ISSUER?: string;
  DBA_JWKS?: string;
  DBA_STATUS_TTL?: string;
  // Seals topic transforms' devicebasedauth.org keys and credentials in D1 (transform-keys.ts);
  // transforms are refused without it outside local development.
  TRANSFORM_KEYS_SECRET?: string;
  /** Seals MCP requestState for elicitation retries (mcp-elicit.ts); else derived from TRANSFORM_KEYS_SECRET. */
  MCP_STATE_SECRET?: string;
  /** Feature gate for RFC 6750 / MCP `insufficient_scope` HTTP 403 step-up on `tools/call` (MCP_PLAN.md item 3). Off by default until live clients are verified not to drop connections on 403. */
  MCP_STEP_UP_ENABLED?: string;
  // Feature gate for the P2PMFA guarded-line two-way voice bridge (guarded-voice.ts).
  // Off by default until the consent/legal policy (docs/legal/guarded-voice-consent.md) is reviewed.
  GUARDED_VOICE_ENABLED?: string;
}

export interface TopicMeta {
  name: string;
  owner: string; // account id
  policy: TopicPolicy;
  created_at: number;
  tier?: string;
}

export type Principal =
  | { kind: "anonymous" }
  | { kind: "token"; accountId: string; tokenId: string; scopes: string[]; caps: { daily: number | null; total: number | null }; transports: Transport[] | null; denyTransports?: Transport[] | null; origins?: string[] | null; ips?: string[] | null; expiresAt?: number | null; /** The sign-in an OAuth client acts for (oauth.ts). */ signin?: string }
  | { kind: "user"; accountId: string | null; clerkId: string; orgId?: string; orgRole?: string; orgAdmin?: boolean }
  | { kind: "device"; accountId: string; deviceId: string; transports: Transport[] | null; denyTransports: Transport[] | null; dba?: DbaGrant; dbaSpend?: { credentialId: string; monthlySpendMicros: number | null }; /** When a signing key attached by a DBA device stops working (ms); null for one that never does. */ expiresAt?: number | null; botWorkspaces?: Record<string, string> };

/** The part of a principal that crosses into Durable Objects. */
export interface Caller {
  accountId: string | null;
  tokenId: string | null;
  deviceId: string | null;
  /** The Google or GitHub sign-in it came through, if any (account-signins.ts). */
  signin?: string;
  caps: { daily: number | null; total: number | null };
  transports: Transport[] | null;
  denyTransports?: Transport[] | null;
  /**
   * The chat member this caller acts as, when it isn't the account itself: an AI client connected
   * through devicebasedauth.org is its own member, `<account>:<credential>` (auth.ts chatMember).
   * Billing always follows accountId.
   */
  member?: string | null;
  /**
   * Workspaces where this caller's connection is linked to an existing member (chat/links.ts):
   * workspace handle → that member's account. In those workspaces' topics it acts as that member;
   * billing still follows accountId.
   */
  chatLinks?: Record<string, string> | null;
}

/**
 * Where a forwarded message's `max_cost_usd_micros` is kept (ROUTING_PLAN.md [R14]): the topic it
 * was first published to. Each topic it is forwarded to claims its deliveries' cost there.
 */
export interface ChainBudget { topic: string }

/** A dry run's plan for one topic the message would be forwarded to. */
export interface ForwardPlan {
  topic: string;
  /** Forwards so far when it arrives there. */
  depth: number;
  cost_micros: number;
  plan: PlannedDelivery[];
  retention_nanos?: number;
  /** Why nothing would be delivered there (the topic is paused or gone). */
  error?: string;
}

export interface PublishInput {
  envelope: Envelope;
  caller: Caller;
  /** If the topic has no owner yet, create it with this owner. */
  autoCreateOwner: string | null;
  /** Account-level transport policy to apply if the topic is auto-created. */
  autoCreateAccountTransports?: { allow: Transport[] | null; deny: Transport[] | null };
  /** Account pricing tier to apply if the topic is auto-created. */
  autoCreateTier?: string;
  /** Account kill-switch state to apply if the topic is auto-created. */
  autoCreateAccountPaused?: boolean;
  /** The topic is named like a chat room of an existing workspace: never auto-create it. */
  chatWorkspace?: boolean;
  /**
   * The relay itself publishes (a chat notification to a member's inbox, spec/chat.md §8). Only
   * internal code sets this; member topics refuse every other publish.
   */
  chatSystem?: boolean;
  /** With chatSystem on an inbox: leave out SMS, voice and WhatsApp (mechanism paid_escalation). */
  noPaidTransports?: boolean;
  /** A scheduled post firing (mechanism scheduled_messages is checked again when it does). */
  scheduled?: boolean;
  /**
   * The relay publishes a `command` event on a command topic for the member who ran it (spec/chat.md
   * §3.5): `from` is theirs, checked by the workspace. Only internal code sets this.
   */
  chatCommand?: { from: Record<string, unknown> };
  /** The device whose signed message authorized this publish (device-message.ts), shown as `from` outside chat. */
  attestedFrom?: { account: string; kind: "bot"; device: string };
  idempotencyKey: string | null;
  bodyHash: string;
  dryRun: boolean;
  /** A dead-letter event (relay-internal): its own failed deliveries are never dead-lettered. */
  deadLetter?: boolean;
  /**
   * A forward from another of the owner's topics (relay-internal, ROUTING_PLAN.md §4): the
   * envelope is stored as is, the transform doesn't run, and `depth` counts forwards so far.
   */
  forward?: { from: string; depth: number; chain?: ChainBudget };
  /** Size of an attachment uploaded with this publish (charged upload + retention to the publisher). */
  attachmentBytes?: number;
  /** How many files those bytes are (chat posts carry up to 10); each is one attachment_upload. */
  attachmentCount?: number;
  route: { mode: RouteMode; maxCost: number | null; deny: Transport[]; allow: Transport[] | null; deadlineS?: number | null };
  /** Optional W3C Trace Context (OpenTelemetry `traceparent`/`tracestate`) recorded in the message trace. */
  traceContext?: { traceparent: string; tracestate?: string };
  /**
   * "ask": a caller that can run the topic's model transform (transforms.ts) wants to be told
   * instead of publishing an untransformed message. Only the public publish path asks.
   */
  transform?: "ask";
  /** The transform already ran (or failed open): its note goes into the message's trace. */
  transformed?: Record<string, unknown>;
}

/** The public half of a topic's model transform, kept by its TopicDO (transforms.ts). */
export interface TransformSummary {
  kind: "summarize" | "translate" | "classify" | "moderate";
  provider: "anthropic" | "openai" | "google";
  model: string;
}

export interface PublishResult {
  message: Envelope;
  created_topic: boolean;
  duplicate: boolean;
  cost_micros: number;
  plan: PlannedDelivery[];
  dry_run: boolean;
  /** Storage expiry epoch seconds (always set, even when signed/encrypted envelopes omit `expires`). */
  store_until?: number;
  /** Chat deletes: ids of stored messages the delete purged (the target and its edits). */
  purged?: string[];
  /**
   * Set only for a publish that asked (PublishInput.transform): nothing was stored or charged;
   * `message` is the finalized envelope to transform and publish again.
   */
  needs_transform?: TransformSummary & { owner: string; tier: string };
  /** Dry runs by the topic's owner: the retention rent they also pay, in nano-dollars (not in `cost_micros`). */
  retention_nanos?: number;
  /** Dry runs by the topic's owner: the plans of the topics this would be forwarded to (their cost is in `cost_micros`). */
  forwards?: ForwardPlan[];
  /** There were more forwards than a dry run follows (MAX_DRY_RUN_FORWARDS), so `cost_micros` leaves some out. */
  forwards_truncated?: boolean;
}

export interface DeliveryJob {
  topic: string;
  owner: string;
  message: Envelope;
  sub: QueuedSubscription;
  reservation: { ref: string; micros: number };
  attempt: number;
  /** The planned SKU (e.g. MMS_SKU for an SMS subscriber getting an MMS); absent on older jobs. */
  sku?: string | null;
  /** Epoch ms after which the job should be skipped rather than delivered (`route.deadline_s`). */
  deadline_ms?: number;
  /** Epoch ms of the publisher's own `expires`: no step runs after it (the alert is over). */
  expires_ms?: number;
  /** Route mode that produced this job (`all` delivers even if already acked on another transport). */
  mode?: RouteMode;
  /** The message is a dead-letter event: a failure here is not dead-lettered again. */
  dl?: boolean;
  /** Topic forwards only: forwards the message has been through, the route it travels with, and its chain's cost budget. */
  fwd?: { depth: number; route: PublishInput["route"]; chain?: ChainBudget };
}
