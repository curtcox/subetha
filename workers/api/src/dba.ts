// devicebasedauth.org ("DBA", PLAN §9, open question 1): devices enroll at devicebasedauth.org and
// hold device-bound credentials for the audience subetha.us; subetha verifies them offline (issuer
// signature, revocation status list, DPoP proof of the device's key) with the vendored
// @devicebasedauth/verify. A subetha account links one DBA account through OpenID Connect; a DBA
// credential of that account then acts as one of its devices.
//
//   Authorization: DBA <credential>   + DPoP: <proof>       a device (publish/subscribe per grant)
//   Authorization: Bearer <dba-access+jwt>                 the same, from a short-lived access token
//
// Grants name actions subetha:publish and subetha:subscribe, with topic patterns as resources
// ("@alice/*", "@alice/doorbell", "@alice/pages_*", and "@me/…" for the linked account's handle;
// spec §1.4); subetha:notify lets a device register its own Web Push/APNs/FCM endpoint for topics
// it may subscribe to (notify.ts); subetha:topics:setup lets it create topics and set the policy
// fields in DEVICE_POLICY_FIELDS; subetha:routing:read and subetha:routing:write let it inspect
// and manage endpoints and subscriptions used by its grant's topics (with routing to a new
// destination gated by an online DBA decision, dba-online.ts); subetha:session is for signing in.
// This deliberately opens topic-scoped alert setup to DBA devices while keeping who may publish
// or read, other topics, billing, account settings, and DBA links with an account admin.
import { dbaLinkQueries } from "./dba-links.ts";
import { deviceQueries } from "./device-queries.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Context, Hono } from "hono";
import { ME_PREFIX, resolveMeResource } from "@subetha/sdk/protocol";
import { audit, getAccount } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { deleteDeviceEndpoints } from "./notify.ts";
import { dropAccountVoiceCredentials } from "./guarded-voice-creds.ts";
import type { Env, Principal } from "./types.ts";
import { stageSiteEvent } from "./site-event-producer.ts";
import { createOidcClient, createSiteAuth, type DbaPayload, type SiteAuth, type SiteAuthResult } from "./vendor/devicebasedauth/site.js";
import { verifyLeakedKeys, type LeakedKeysPayload } from "./vendor/devicebasedauth/leaked-keys.js";
import { verifyJwt } from "./vendor/devicebasedauth/jwt.js";
import { verifyMessage, type DbaMessage } from "./vendor/devicebasedauth/message.js";
import { VerificationError } from "./vendor/devicebasedauth/credential.js";
import type { PrincipalFn, Vars } from "./http.ts";


export const DBA_AUDIENCE = "subetha.us";
export const DBA_NAMESPACE = "subetha";
export const DBA_ACTIONS = ["publish", "subscribe", "notify", "account:read", "topics:setup", "routing:read", "routing:write", "tokens:write"] as const;
/**
 * What subetha:topics:setup lets a device set on topics its grant names: whether anyone may read them,
 * how long they are kept, spending caps, rate limits, and alert-routing policy (min_priority,
 * dead_letter, dead_letter_on, quiet_hours). Everything else in a policy (who may publish or read,
 * allow/deny transports, email_senders, paused) stays with the account's admin, and a device's
 * change keeps those fields as they are.
 */
export const DEVICE_POLICY_FIELDS = [
  "public_read", "retention_s", "daily_cap_micros", "monthly_cap_micros", "max_cost_per_message_micros",
  "rate_per_min", "burst", "min_priority", "dead_letter", "dead_letter_on", "quiet_hours",
] as const;
export type DbaAction = (typeof DBA_ACTIONS)[number];
const DEFAULT_ISSUER = "https://devicebasedauth.org";
const LINK_TTL_MS = 10 * 60_000;
const MAX_PENDING_LINKS = 10;
// A DPoP proof is accepted for 60 s either side of now (plus clock skew); remember it for longer.
const PROOF_REPLAY_MS = 4 * 60_000;
const LINK_CACHE_S = 60;
/** Verification failures that say DBA couldn't be asked, not that the credential is bad. */
const UNAVAILABLE = new Set(["jwks_unavailable", "status_unavailable"]);

/** What a DBA credential lets its device do here, carried on the device principal. */
export interface DbaGrant {
  monthlySpendMicros: number | null;
  expiresAt: number;
  service?: string;
  dbaAccount: string;
  credentialId: string;
  /** The credential's revocation status-list entry. */
  status: { uri: string; idx: number };
  /** Per-day cap (µ$) on this credential: the per-client OAuth cap, for MCP connector tokens (connector.ts). */
  dailySpendMicros?: number | null;
  /** The connected client's name as DBA shows it (MCP connector tokens), e.g. "Claude". */
  clientName?: string;
  /** The connected client's OAuth client_id (MCP connector tokens). */
  clientId?: string;
  /**
   * Workspaces where this connector is linked to an existing member (chat/links.ts): workspace
   * handle → that member's account. Loaded when the token is verified, so revoking takes effect
   * on the next request.
   */
  chatLinks?: Record<string, string>;
  /** The connection's resolved grants (MCP connector tokens): what a chat bridge it pairs is held to (chat/bridges.ts). */
  grants?: unknown;
  /** Set when this principal is a chat bridge acting for a linked connection (chat/bridges.ts), not the connection itself. */
  bridge?: { id: string; workspace: string };
  allows(action: DbaAction, topic?: string): boolean;
  /** True when the grant allows this action on `topic` either offline or via an online DBA decision. */
  canRequestOnline(action: DbaAction, topic?: string): boolean;
  /** Resource string to send to DBA's online /api/v1/authorize (preserving "@me/..." when matched via @me). */
  onlineResource(action: DbaAction, topic?: string): string | undefined;
  /** Does some grant allow one of these actions on some resource (whatever the resource)? */
  holdsAny(actions: readonly DbaAction[]): boolean;
}

export const dbaIssuer = (env: Env) => (env.DBA_ISSUER || DEFAULT_ISSUER).replace(/\/$/, "");

/**
 * Fetch for the verifier and the OIDC client. In local development and tests, DBA_JWKS stands in
 * for the issuer's JWKS and CACHE keys "dba-fixture:<url>" for its other documents, the way
 * CLERK_JWKS stands in for Clerk's.
 */
export function dbaFetch(env: Env): (input: string, init?: RequestInit) => Promise<Response> {
  if (env.ENVIRONMENT !== "local" || !env.DBA_JWKS) return (input, init) => fetch(input, init);
  return async (input, init) => {
    if (input === `${dbaIssuer(env)}/api/v1/authorize`) return fetch(input, init);
    if (input === `${dbaIssuer(env)}/.well-known/jwks.json`) return new Response(env.DBA_JWKS, { headers: { "content-type": "application/json" } });
    const body = await env.CACHE.get(`dba-fixture:${input}`);
    return body === null ? new Response("not found", { status: 404 }) : new Response(body);
  };
}

// One verifier per isolate keeps the issuer's keys and status lists cached between requests.
let site: { key: string; auth: SiteAuth } | null = null;
function siteAuth(env: Env): SiteAuth {
  const key = `${dbaIssuer(env)}|${env.DBA_STATUS_TTL ?? ""}|${env.ENVIRONMENT}|${env.DBA_API_KEY ? "1" : ""}`;
  if (site?.key !== key) {
    const statusTtl = env.DBA_STATUS_TTL !== undefined ? Number(env.DBA_STATUS_TTL) : undefined;
    site = {
      key,
      auth: createSiteAuth({
        audience: DBA_AUDIENCE, namespace: DBA_NAMESPACE, scopes: [...DBA_ACTIONS],
        // The subetha account is looked up after verification (it needs env); replay is checked in
        // the account's Durable Object, which, unlike this isolate's memory, every request shares.
        linkedUser: async (dbaAccount) => dbaAccount,
        issuer: dbaIssuer(env), fetch: dbaFetch(env), replay: false,
        ...(env.DBA_API_KEY ? { online: { apiKey: env.DBA_API_KEY } } : {}),
        ...(statusTtl !== undefined && Number.isFinite(statusTtl) ? { statusTtl } : {}),
      }),
    };
  }
  return site.auth;
}

/** The isolate's DBA verifier (used by dba-online.ts for online /api/v1/authorize checks). */
export function siteVerifier(env: Env) {
  return siteAuth(env).verifier;
}

/** Verify and apply a devicebasedauth.org webhook (spec/events.md): revocations at once, events.consent returned. */
export async function dbaEvent(env: Env, body: string) {
  return siteAuth(env).verifier.handleEvent(body);
}

/**
 * Verify a devicebasedauth.org leaked-key notice for subetha.us (spec/leaked-keys.md there): its
 * keys, or throws the verifier's VerificationError (`code` names why).
 */
export async function dbaLeakedKeys(env: Env, jws: string): Promise<LeakedKeysPayload> {
  const verifier = siteAuth(env).verifier;
  const check = async (force: boolean) => (await verifyLeakedKeys(jws, { jwks: await verifier.jwks(force), issuer: verifier.issuer, audience: DBA_AUDIENCE })).payload;
  try { return await check(false); } catch (e) { if ((e as { code?: string })?.code !== "unknown_kid") throw e; return check(true); }
}

/** True when the request presents a DBA credential (scheme DBA, or a Bearer DBA access token). */
function hasDbaCredential(req: Request): boolean {
  const h = req.headers.get("authorization");
  if (!h) return false;
  const [scheme, value] = h.split(/\s+/, 2);
  if (scheme?.toLowerCase() === "dba") return true;
  if (scheme?.toLowerCase() !== "bearer" || !value?.startsWith("eyJ")) return false;
  try {
    const header = JSON.parse(atob(value.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as { typ?: string };
    return header.typ === "dba-access+jwt";
  } catch {
    return false;
  }
}

/** The subetha account a DBA account is linked to, or null. */
export async function linkedAccount(env: Env, dbaAccount: string): Promise<string | null> {
  const cacheKey = `dba-link:${dbaAccount}`;
  const cached = await env.CACHE.get(cacheKey);
  if (cached !== null) return cached || null;
  const row = await dbaLinkQueries.accountIdByDbaAccount(env.DB).bind(dbaAccount).first<{ account_id: string }>();
  await env.CACHE.put(cacheKey, row?.account_id ?? "", { expirationTtl: LINK_CACHE_S });
  return row?.account_id ?? null;
}

/**
 * The refusal for a DBA account that no subetha account is linked to, saying both ways out:
 * signing in to the console with devicebasedauth.org (which creates an account linked to it), or
 * linking it from an account you already have.
 */
export function notLinkedError(env: Env, dbaAccount: string): ApiError {
  const base = (env.BASE_URL || "https://subetha.us").replace(/\/+$/, "");
  const links = { signin: `${base}/console/`, link: `${base}/console/#tab=devices`, docs: `${base}/docs/agents.html` };
  return new ApiError("forbidden",
    `devicebasedauth.org account ${dbaAccount} isn't linked to a SubEtha account yet. New to SubEtha: open ${links.signin} and choose "Sign in with devicebasedauth.org"; that creates a SubEtha account linked to it. Already have one: sign in there and link devicebasedauth.org under Devices (${links.link}). Then try again; there's no need to reconnect.`,
    { code: "account_not_linked", reason: "account_not_linked", dba_account: dbaAccount, links });
}

export function verificationError(r: Extract<SiteAuthResult, { ok: false }>): ApiError {
  if (r.status === 503) return new ApiError("provider_unavailable", `devicebasedauth.org is unavailable (${r.code}); try again shortly`, { dba_code: r.code });
  return new ApiError("unauthorized", `devicebasedauth.org credential refused: ${r.code}${r.message ? ` (${r.message})` : ""}`, { dba_code: r.code });
}

/** A device's last-seen time is kept to the hour: writing it on every request would cost a row each time. */
export const seenLongAgo = (at: number | null, now = Date.now()) => at === null || now - at >= 3_600_000;

type DeviceRow = { account_id: string; paused: number; allow_transports: string | null; deny_transports: string | null; revoked_at: number | null;
  last_seen_at: number | null; dba_credential: string | null; dba_status_uri: string | null; dba_status_idx: number | null; dba_monthly_cap_micros: number | null; dba_expires_at: number | null };

/**
 * A device principal for a request carrying a DBA credential, or null when it carries none.
 * The device is listed (and can be paused, limited or revoked) like any other, as "dba:<id>".
 */
export async function authenticateDba(req: Request, env: Env): Promise<Principal | null> {
  if (!hasDbaCredential(req)) return null;
  const auth = siteAuth(env);
  const r = await auth.authenticate(req);
  if (!r) return null;
  if (!r.ok) throw verificationError(r);
  const accountId = await linkedAccount(env, r.dbaAccount);
  if (!accountId) throw notLinkedError(env, r.dbaAccount);
  if (r.proof && !(await accountStub(env, accountId).claimNonce(`dpop:${r.proof.jkt}:${r.proof.jti}`, PROOF_REPLAY_MS))) {
    throw new ApiError("unauthorized", "replayed DPoP proof", { dba_code: "replayed_proof" });
  }
  // Awaited here so a refusal rejects this call, not a detached promise (workerd reports those).
  if (r.payload.svc === "events") return await eventsPrincipal(req, env, auth, r, accountId);
  if (r.payload.svc !== undefined) {
    if (r.payload.svc !== "joined-view" || r.kind !== "access" || r.payload.exp - r.payload.iat > 300 || new URL(req.url).pathname !== "/v1/dba/summary" || req.method !== "GET" || !auth.allows(r, "account:read")) throw new ApiError("forbidden", "service tokens may only read account summaries");
    return { kind: "device", accountId, deviceId: `service:${r.credentialId}`, transports: null, denyTransports: null,
      dba: { ...dbaGrant(r, await grantChecker(env, auth, r, accountId)), service: "joined-view" } };
  }
  return await devicePrincipal(env, auth, r, accountId);
}

/**
 * The device that signed a device message (DBA spec/messages.md), as a principal: its credential
 * verified like a request's, then the message's signature and time. Its addressee is for the
 * receiver to check, not the relay.
 */
export async function messageDevice(env: Env, jws: string, credential: string) {
  const auth = siteAuth(env);
  let payload: DbaPayload, message: DbaMessage;
  try {
    ({ payload } = await auth.verifier.verify(credential));
    const to = (JSON.parse(atob(jws.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { to?: unknown }).to;
    ({ payload: message } = await verifyMessage(jws, { credential: payload, names: [String(to)] }));
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    if (!(e instanceof VerificationError) || typeof code !== "string") throw e;
    throw verificationError({ ok: false, status: UNAVAILABLE.has(code) ? 503 : 401, code, message: e.message });
  }
  if (payload.svc !== undefined) throw new ApiError("forbidden", "only a device's own credential can authorize a message");
  const accountId = await linkedAccount(env, payload.acct);
  if (!accountId) throw notLinkedError(env, payload.acct);
  const r: Authenticated = { ok: true, userId: payload.acct, dbaAccount: payload.acct, deviceId: payload.sub, credentialId: payload.cid, kind: "device", session: false, scopes: [], caveats: {}, payload, proof: null };
  return { principal: await devicePrincipal(env, auth, r, accountId), payload, message };
}

/** The listed device for a verified credential, refused while it is paused or revoked here. */
async function devicePrincipal(env: Env, auth: SiteAuth, r: Authenticated, accountId: string): Promise<Extract<Principal, { kind: "device" }>> {
  const id = `dba:${r.deviceId}`;
  const now = Date.now();
  // The latest credential's revocation entry, so the device's push endpoints (notify.ts) can be
  // checked when it isn't making requests.
  const status = r.payload.status.status_list;
  const grant = dbaGrant(r, await grantChecker(env, auth, r, accountId));
  const credential = { dba_credential: r.credentialId, dba_status_uri: status.uri, dba_status_idx: status.idx, dba_monthly_cap_micros: grant.monthlySpendMicros ?? null, dba_expires_at: grant.expiresAt ?? null };
  let row = await deviceQueries.dbaRecordById(env.DB).bind(id).first<DeviceRow>();
  const name = typeof r.payload.device?.name === "string" ? r.payload.device.name.slice(0, 64) : "";
  if (!row || row.account_id !== accountId) {
    // First use here, or the DBA account was linked to another subetha account since: the device
    // starts fresh in this account, with none of the old account's pause or transport settings.
    await deviceQueries.upsertDbaDevice(env.DB)
      .bind(id, accountId, name, now, now, id, r.credentialId, status.uri, status.idx, grant.monthlySpendMicros, grant.expiresAt).run();
    await audit(env, accountId, `device:${id}`, "device.enroll", { id, via: "devicebasedauth.org", credential: r.credentialId });
    row = { account_id: accountId, paused: 0, allow_transports: null, deny_transports: null, revoked_at: null, last_seen_at: now, ...credential };
  } else if (row.revoked_at) {
    // Revoked here: only a credential issued after the revocation brings the device back (the
    // owner approved it again at devicebasedauth.org).
    if (r.payload.iat * 1000 <= row.revoked_at) throw new ApiError("unauthorized", "device revoked; approve a new devicebasedauth.org credential for it to use it again");
    await deviceQueries.reinstateDbaDevice(env.DB).bind(r.credentialId, status.uri, status.idx, grant.monthlySpendMicros, grant.expiresAt, id).run();
    await audit(env, accountId, `device:${id}`, "device.enroll", { id, via: "devicebasedauth.org", credential: r.credentialId, reinstated: true });
  } else if (seenLongAgo(row.last_seen_at, now) || (Object.keys(credential) as (keyof typeof credential)[]).some((k) => row![k] !== credential[k])) {
    await deviceQueries.refreshDbaDevice(env.DB).bind(now, r.credentialId, status.uri, status.idx, grant.monthlySpendMicros, grant.expiresAt, id).run();
  }
  if (row.paused) throw new ApiError("topic_paused", "device is paused");
  return {
    kind: "device",
    accountId,
    deviceId: id,
    transports: row.allow_transports ? JSON.parse(row.allow_transports) : null,
    denyTransports: row.deny_transports ? JSON.parse(row.deny_transports) : null,
    dba: grant,
  };
}

/**
 * A site-event publish token (DBA B11 J7, spec/site-events.md): minted by devicebasedauth.org for
 * one source site, keyless, at most five minutes, with exactly one grant publishing to one exact
 * topic. Like a joined-view read it creates no device row, list entry or rent; the grant's monthly
 * budget is enforced by the credential/month counter, and revocation by its status-list entry.
 */
async function eventsPrincipal(req: Request, env: Env, auth: SiteAuth, r: Extract<SiteAuthResult, { ok: true }>, accountId: string): Promise<Principal> {
  const grants = r.payload.grants as Grant[] | undefined;
  const g = Array.isArray(grants) && grants.length === 1 ? grants[0] : undefined;
  const topic = Array.isArray(g?.resources) && g.resources.length === 1 ? g.resources[0] : undefined;
  const ok = r.kind === "access" && r.payload.exp - r.payload.iat <= 300 && ["POST", "PUT"].includes(req.method) &&
    Array.isArray(g?.actions) && g.actions.length === 1 && g.actions[0] === "subetha:publish" && typeof topic === "string" && !topic.includes("*");
  if (!ok) throw new ApiError("forbidden", "event tokens may only publish to their one topic", { code: "event_token_scope" });
  return { kind: "device", accountId, deviceId: `service:${r.credentialId}`, transports: null, denyTransports: null,
    dba: { ...dbaGrant(r, await grantChecker(env, auth, r, accountId)), service: "events" } };
}

export type Authenticated = Extract<SiteAuthResult, { ok: true }>;
type Grant = { resources?: unknown[] } & Record<string, unknown>;

/**
 * Grants with "@me/" in resources resolved to the linked account's handle (spec §1.4), so an app
 * can ask for "@me/pages_*" before it knows the handle. A grant whose "@me/" resource can't be
 * resolved (no handle yet) keeps a resource that matches no topic.
 */
export function resolveGrants(grants: unknown, handle: string | null): unknown {
  if (!Array.isArray(grants)) return grants;
  return grants.map((g: Grant) => {
    if (!g || typeof g !== "object" || !Array.isArray(g.resources) || !g.resources.some((r) => typeof r === "string" && r.startsWith(ME_PREFIX))) return g;
    return { ...g, resources: g.resources.map((r) => (typeof r === "string" && r.startsWith(ME_PREFIX) ? resolveMeResource(r, handle) ?? `!unresolved:${r}` : r)) };
  });
}

/** Tightest local monthly caveat, rounded down; other audiences do not constrain SubEtha. */
export function monthlySpendMicros(grants: unknown): number | null {
  if (!Array.isArray(grants)) return null;
  const limits = grants.filter(g => Array.isArray(g?.actions) && g.actions.some((a: unknown) => typeof a === "string" && a.startsWith("subetha:")))
    .map(g => g.limits?.spend_usd_per_month).filter((v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0);
  return limits.length ? Math.floor(Math.min(...limits) * 1000000 + 1e-6) : null;
}

export function dbaGrant(r: Authenticated, checked: { allows: DbaGrant["allows"]; canRequestOnline: DbaGrant["canRequestOnline"]; onlineResource: DbaGrant["onlineResource"]; grants: unknown }): DbaGrant {
  // Every resource a grant names stands for itself ("prefix*" by its prefix), so trying each one
  // (and none, for grants on every resource) finds a grant that passes on some resource.
  const candidates: (string | undefined)[] = [undefined];
  for (const g of Array.isArray(checked.grants) ? (checked.grants as Grant[]) : []) {
    for (const res of Array.isArray(g?.resources) ? g.resources : []) if (typeof res === "string") candidates.push(res.endsWith("*") ? res.slice(0, -1) : res);
  }
  const { allows, canRequestOnline, onlineResource } = checked;
  return {
    monthlySpendMicros: monthlySpendMicros(r.payload.grants), expiresAt: r.payload.exp * 1000,
    dbaAccount: r.dbaAccount, credentialId: r.credentialId, status: r.payload.status.status_list,
    allows, canRequestOnline, onlineResource,
    holdsAny: (actions) => actions.some((a) => candidates.some((res) => canRequestOnline(a, res))),
  };
}

/** Decides one action on one topic for a verified credential, with "@me/" resolved. */
export async function grantChecker(env: Env, auth: SiteAuth, r: Authenticated, accountId: string): Promise<{ allows: DbaGrant["allows"]; canRequestOnline: DbaGrant["canRequestOnline"]; onlineResource: DbaGrant["onlineResource"]; grants: unknown }> {
  const decide = (payload: DbaPayload, action: DbaAction, topic?: string) =>
    auth.verifier.decide(payload, { action: `${DBA_NAMESPACE}:${action}`, resource: topic }, { proof: r.proof });
  const usesMe = Array.isArray(r.payload.grants) && JSON.stringify(r.payload.grants).includes(`"${ME_PREFIX}`);
  if (!usesMe) {
    return {
      allows: (action, topic) => auth.allows(r, action, topic),
      canRequestOnline: (action, topic) => { const d = decide(r.payload, action, topic); return d.allow || !!d.online_required; },
      onlineResource: (_action, topic) => topic,
      grants: r.payload.grants,
    };
  }
  const handle = (await getAccount(env, accountId))?.handle ?? null;
  const resolved: Authenticated = { ...r, payload: { ...r.payload, grants: resolveGrants(r.payload.grants, handle) as DbaPayload["grants"] } };
  const handlePrefix = handle ? `@${handle}/` : null;
  return {
    allows: (action, topic) => auth.allows(resolved, action, topic),
    canRequestOnline: (action, topic) => { const d = decide(resolved.payload, action, topic); return d.allow || !!d.online_required; },
    onlineResource: (action, topic) => {
      if (topic === undefined) return undefined;
      const raw = decide(r.payload, action, topic);
      if (raw.allow || raw.online_required) return topic;
      if (handlePrefix && topic.startsWith(handlePrefix)) return `${ME_PREFIX}${topic.slice(handlePrefix.length)}`;
      return topic;
    },
    grants: resolved.payload.grants,
  };
}

/** Throws unless a DBA device's grants allow this action on this topic (other principals pass). */
export function requireDbaGrant(p: Principal, action: DbaAction, topic: string) {
  if (p.kind === "device" && p.dba && !p.dba.allows(action, topic)) {
    throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for ${DBA_NAMESPACE}:${action} on ${topic}`, { required_scope: `${DBA_NAMESPACE}:${action}` });
  }
}

/** For a signing key attached by a DBA device: has its credential been revoked at devicebasedauth.org? */
export async function attachedCredentialRevoked(env: Env, uri: string, idx: number): Promise<boolean> {
  return siteAuth(env).verifier.isRevoked({ status: { status_list: { uri, idx } } });
}

function oidcClient(env: Env) {
  return createOidcClient({ clientId: DBA_AUDIENCE, redirectUri: `${env.BASE_URL}/auth/dba/callback`, issuer: dbaIssuer(env), fetch: dbaFetch(env) });
}

export async function beginDbaOidc(env: Env) {
  try {
    return await oidcClient(env).begin({ scope: "openid" });
  } catch (e) {
    throw new ApiError("provider_unavailable", `devicebasedauth.org is unavailable: ${(e as Error).message}`);
  }
}

interface OidcCallback {
  state: string;
  params: URLSearchParams;
}

export async function readDbaOidcCallback(req: Context<Vars>["req"]): Promise<OidcCallback> {
  const body = (await req.json().catch(() => ({}))) as { code?: unknown; state?: unknown; error?: unknown };
  if (typeof body.state !== "string" || (typeof body.code !== "string" && typeof body.error !== "string")) throw new ApiError("bad_request", "code and state are required");
  const params = new URLSearchParams({ state: body.state });
  if (typeof body.code === "string") params.set("code", body.code);
  if (typeof body.error === "string") params.set("error", body.error);
  return { state: body.state, params };
}

export async function finishDbaOidc(env: Env, callback: OidcCallback, saved: { nonce: string; verifier: string }): Promise<string> {
  let claims;
  try {
    claims = await oidcClient(env).finish(callback.params, { state: callback.state, nonce: saved.nonce, verifier: saved.verifier });
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "issuer_unavailable") throw new ApiError("provider_unavailable", "devicebasedauth.org is unavailable; try again");
    throw new ApiError("unauthorized", `devicebasedauth.org sign-in failed: ${(e as Error).message}`, { dba_code: code ?? null });
  }
  return typeof claims.acct === "string" ? claims.acct : claims.sub;
}

/** The JWT type of devicebasedauth.org's link checks (GET /v1/dba/link-status). */
const LINK_CHECK_TYP = "dba-link-check+jwt";
/** How long a link check may live, in seconds (DBA mints them for 60 s). */
const LINK_CHECK_MAX_S = 120;

/**
 * Is this DBA account linked to a subetha account? Answers devicebasedauth.org, which asks while
 * its owner approves an AI client for subetha.us, so it can offer to create or link an account
 * before the client is refused with account_not_linked. The question is a short-lived JWT the
 * issuer signs (typ dba-link-check+jwt, svc "link-check", aud subetha.us, acct the DBA account):
 * no one else can learn which DBA accounts are linked here, and the answer is only the boolean.
 */
async function dbaLinkStatus(env: Env, req: Request): Promise<{ site: string; linked: boolean }> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) throw new ApiError("unauthorized", "a devicebasedauth.org link check is required (Authorization: Bearer <dba-link-check+jwt>)");
  const verifier = siteAuth(env).verifier;
  const check = async (force: boolean) => (await verifyJwt(m[1]!, await verifier.jwks(force), { issuer: verifier.issuer, audience: DBA_AUDIENCE, typ: LINK_CHECK_TYP, maxLifetime: LINK_CHECK_MAX_S })).payload;
  let payload: Record<string, unknown>;
  try {
    try { payload = await check(false); } catch (e) { if ((e as Error).message !== "unknown_key") throw e; payload = await check(true); }
  } catch (e) {
    throw new ApiError("unauthorized", `link check refused: ${(e as Error).message}`, { dba_code: (e as Error).message });
  }
  if (payload.svc !== "link-check" || typeof payload.acct !== "string" || !payload.acct || payload.acct.length > 128) throw new ApiError("unauthorized", "link check refused: not a link check");
  return { site: DBA_AUDIENCE, linked: (await linkedAccount(env, payload.acct)) !== null };
}

export async function dropLinkCache(env: Env, dbaAccount: string) {
  await env.CACHE.delete(`dba-link:${dbaAccount}`);
}

/**
 * Immediately revoke active DBA-backed authority when a DBA account is unlinked or replaced
 * (PRINCIPLES.md §10.2): close open DBA device streams (including enrolled DBA-attached keys)
 * and stop active transforms and as-me endpoint credentials belonging to the old DBA account.
 */
async function revokeUnlinkedDbaAuthority(env: Env, accountId: string, oldDbaAccount: string): Promise<void> {
  const [topics, dbaDevices, transforms, asMeRows] = await Promise.all([
    topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>(),
    deviceQueries.activeDbaIdsForAccount(env.DB).bind(accountId).all<{ id: string }>(),
    env.DB.prepare("SELECT topic FROM topic_transforms WHERE account_id = ? AND dba_account = ? AND state = 'active'").bind(accountId, oldDbaAccount).all<{ topic: string }>(),
    env.DB.prepare("SELECT endpoint_id FROM endpoint_credentials WHERE account_id = ? AND dba_account = ? AND state = 'active'").bind(accountId, oldDbaAccount).all<{ endpoint_id: string }>(),
  ]);
  for (const t of topics.results) {
    const stub = topicStub(env, t.name);
    await stub.closeDbaDevices(4403, "devicebasedauth.org account unlinked");
    for (const d of dbaDevices.results) await stub.closeDevice(d.id, 4403, "devicebasedauth.org account unlinked");
  }
  const now = Date.now();
  for (const tr of transforms.results) {
    await env.DB.prepare("UPDATE topic_transforms SET state = 'revoked', last_error = 'devicebasedauth.org account unlinked', updated_at = ? WHERE topic = ? AND dba_account = ?").bind(now, tr.topic, oldDbaAccount).run();
    await topicStub(env, tr.topic).setTransform(null);
  }
  for (const ep of asMeRows.results) {
    await env.DB.prepare("UPDATE endpoint_credentials SET state = 'revoked', last_error = 'devicebasedauth.org account unlinked', updated_at = ? WHERE endpoint_id = ? AND dba_account = ?").bind(now, ep.endpoint_id, oldDbaAccount).run();
    await endpointQueries.unverifyOwned(env.DB).bind(ep.endpoint_id, accountId).run();
  }
}

export function registerDbaRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  // devicebasedauth.org redirects here after the owner approves; the code moves into the fragment
  // (never sent to a server again) and the signed-in console finishes the link.
  // The state says which flow it was: signing in (dba-signin.ts) or linking a signed-in account.
  app.get("/auth/dba/callback", async (c) => {
    const u = new URL(c.req.url);
    const keep = new URLSearchParams();
    for (const k of ["code", "state", "error", "error_description"]) { const v = u.searchParams.get(k); if (v !== null) keep.set(k, v); }
    const state = u.searchParams.get("state");
    const signin = state ? await c.env.DB.prepare("SELECT 1 AS x FROM dba_signin_states WHERE state = ?").bind(state).first() : null;
    const flow = signin ? "dba-signin" : "dba-callback";
    return new Response(null, { status: 302, headers: { location: `/console/#${flow}=1&${keep.toString()}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  });

  // devicebasedauth.org asks while approving an AI client; rate-limited per IP (app.ts).
  app.get("/v1/dba/link-status", async (c) => {
    const r = await dbaLinkStatus(c.env, c.req.raw);
    return c.json(r, 200, { "cache-control": "no-store" });
  });

  app.get("/v1/dba/link", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const row = await dbaLinkQueries.linkByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string; linked_at: number }>();
    return c.json({ linked: !!row, dba_account: row?.dba_account ?? null, linked_at: row?.linked_at ?? null, issuer: dbaIssuer(c.env), audience: DBA_AUDIENCE });
  });

  app.post("/v1/dba/link/start", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const now = Date.now();
    await c.env.DB.prepare("DELETE FROM dba_link_states WHERE expires_at < ?").bind(now).run();
    const pending = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM dba_link_states WHERE account_id = ?").bind(accountId).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING_LINKS) throw new ApiError("rate_limited", "too many link attempts in progress; finish one or wait 10 minutes");
    const begun = await beginDbaOidc(c.env);
    await c.env.DB.prepare("INSERT INTO dba_link_states (state, account_id, nonce, verifier, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(begun.state.state, accountId, begun.state.nonce, begun.state.verifier, now + LINK_TTL_MS).run();
    return c.json({ url: begun.url, expires_in: LINK_TTL_MS / 1000 });
  });

  app.post("/v1/dba/link/finish", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const callback = await readDbaOidcCallback(c.req);
    // Single use: the state row is gone whatever happens next.
    const saved = await c.env.DB.prepare("DELETE FROM dba_link_states WHERE state = ? RETURNING account_id, nonce, verifier, expires_at").bind(callback.state).first<{ account_id: string; nonce: string; verifier: string; expires_at: number }>();
    if (!saved || saved.account_id !== accountId || saved.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired link attempt; start again");
    const dbaAccount = await finishDbaOidc(c.env, callback, saved);
    const existing = await dbaLinkQueries.accountIdByDbaAccount(c.env.DB).bind(dbaAccount).first<{ account_id: string }>();
    if (existing && existing.account_id !== accountId) throw new ApiError("conflict", "that devicebasedauth.org account is linked to another subetha account; unlink it there first");
    const previous = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    const replacing = !!previous && previous.dba_account !== dbaAccount;
    // The identity being replaced pays for its own notice, while it still pays for this account.
    if (replacing) await stageSiteEvent(c.env, accountId, { type: "account.link_removed", id: `${previous.dba_account}${Date.now()}`, dbaAccount: previous.dba_account, data: {} });
    // Money in tally belongs to the payer: what this account holds goes back to the old one first.
    await accountStub(c.env, accountId).payerChanged(true);
    await c.env.DB.batch([
      dbaLinkQueries.deleteByAccountId(c.env.DB).bind(accountId),
      dbaLinkQueries.insert(c.env.DB).bind(dbaAccount, accountId, Date.now()),
    ]);
    if (previous) await dropLinkCache(c.env, previous.dba_account);
    // Another DBA account's devices no longer act for this account: their push endpoints, streams and credentials go.
    if (replacing && previous) {
      await deleteDeviceEndpoints(c.env, accountId, null, "devicebasedauth.org account unlinked");
      await dropAccountVoiceCredentials(c.env, accountId, "credential_revoked");
      await revokeUnlinkedDbaAuthority(c.env, accountId, previous.dba_account);
    }
    await accountStub(c.env, accountId).payerChanged();
    await dropLinkCache(c.env, dbaAccount);
    await audit(c.env, accountId, actorOf(p), "dba.link", { dba_account: dbaAccount, replaced: previous?.dba_account ?? null });
    return c.json({ linked: true, dba_account: dbaAccount });
  });

  app.delete("/v1/dba/link", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const linked = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    if (!linked) throw new ApiError("not_found", "no devicebasedauth.org account is linked");
    // Paid by the identity leaving, while it still pays; then its money here goes back to it.
    await stageSiteEvent(c.env, accountId, { type: "account.link_removed", id: `${linked.dba_account}${Date.now()}`, dbaAccount: linked.dba_account, data: {} });
    await accountStub(c.env, accountId).payerChanged(true);
    const row = await dbaLinkQueries.deleteReturning(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    if (!row) throw new ApiError("not_found", "no devicebasedauth.org account is linked");
    await accountStub(c.env, accountId).payerChanged();
    await dropLinkCache(c.env, row.dba_account);
    await deleteDeviceEndpoints(c.env, accountId, null, "devicebasedauth.org account unlinked");
    await dropAccountVoiceCredentials(c.env, accountId, "credential_revoked");
    await revokeUnlinkedDbaAuthority(c.env, accountId, row.dba_account);
    await audit(c.env, accountId, actorOf(p), "dba.unlink", { dba_account: row.dba_account });
    return c.json({ linked: false });
  });
}
