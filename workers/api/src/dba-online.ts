// Online DBA authorization decisions (POST {issuer}/api/v1/authorize) and topic-scoped routing
// grant checks for DBA devices managing alert endpoints and subscriptions (^device-alert-setup).
//
// DBA bills subetha.us for every decision (allowed or denied), so dba_decision is reserved under
// the credential's cap before asking DBA, settled on a decision (200/401/403), and released when
// DBA could not decide (network error, 5xx, 429). One HTTP request carries one DPoP proof, so
// each request makes at most one online authorize call to DBA.
import { actionPriceMicros } from "@subetha/pricing";
import { base64urlEncode, ulid, utf8 } from "@subetha/sdk/protocol";
import { accountTier } from "./accounts.ts";
import { callerOf } from "./auth.ts";
import { DBA_NAMESPACE, siteVerifier, type DbaAction } from "./dba.ts";
import { accountStub } from "./durable/account.ts";
import { topicsForEndpoint } from "./endpoint-model.ts";
import { ApiError } from "./errors.ts";
import { ledgerRef } from "./ledger-refs.ts";
import type { DbaDevicePrincipal } from "./notify.ts";
import { PRICES } from "./price-table.ts";
import type { Env } from "./types.ts";
import type { C } from "./http.ts";

/** Base64url SHA-256 digest of a request body (43 chars) for DBA online gate binding. */
export async function sha256Base64url(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text) as BufferSource));
  return base64urlEncode(hash);
}

export const isDryRun = (c: C) => ["1", "true", "yes"].includes((c.req.header("x-dry-run") ?? c.req.query("dry_run") ?? "").toLowerCase());

/** Maps an in-process MCP sub-request back to its outer /mcp Request (holding Authorization & DPoP). */
const outerAuthRequests = new WeakMap<Request, Request>();
export function bindOuterAuthRequest(inner: Request, outer: Request) {
  outerAuthRequests.set(inner, outer);
}

/** Parses a raw JSON request body, failing with 400 on malformed JSON. */
export function parseRawJson<T>(raw: string): T {
  try { return JSON.parse(raw) as T; } catch { throw new ApiError("bad_request", "invalid JSON body"); }
}

/** Can this relay ask DBA online at all? Only with a key of its own, which only its operator can set. */
export const onlineDecisionsEnabled = (env: Env): boolean => !!env.DBA_API_KEY;

/** Refuses, before anything is charged or anyone is asked, when this relay can't make online decisions. */
export function requireOnlineDecisions(env: Env, fullAction: string): void {
  if (onlineDecisionsEnabled(env)) return;
  throw new ApiError("forbidden", `${fullAction} needs an online devicebasedauth.org decision, which this relay has not enabled: its operator must set DBA_API_KEY`, { code: "online_required" });
}

/**
 * Asks DBA online (`POST /api/v1/authorize`) to approve `action` on `topic`, binding any gate
 * approval to `bodySha256`. Fails closed before calling DBA if `topic` is outside the credential's
 * grant, if dry-run is requested, or if `DBA_API_KEY` is unset. Returns µ$ charged for the decision.
 */
export async function authorizeDbaOnline(
  c: C,
  p: DbaDevicePrincipal,
  action: DbaAction,
  topic: string | undefined,
  bodySha256: string,
): Promise<number> {
  const fullAction = `${DBA_NAMESPACE}:${action}`;
  if (!p.dba.canRequestOnline(action, topic)) {
    throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for ${fullAction}${topic ? ` on ${topic}` : ""}`, { required_scope: fullAction });
  }
  if (isDryRun(c)) {
    throw new ApiError("forbidden", `${fullAction} needs a devicebasedauth.org decision, which dry runs do not make; send the request without dry_run`, { code: "online_decision_required" });
  }
  requireOnlineDecisions(c.env, fullAction);
  const tier = await accountTier(c.env, p.accountId);
  const unitPrice = actionPriceMicros(PRICES, "dba_decision", tier);
  const caller = callerOf(p);
  const acct = accountStub(c.env, p.accountId);
  const verifier = siteVerifier(c.env);
  const ref = ledgerRef("dba_decision", ulid());
  const reserved = await acct.reserve(unitPrice, ref, caller.tokenId, { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total }, null, "sku=dba_decision");
  if (!reserved.ok) {
    if (reserved.code === "insufficient_balance") {
      throw new ApiError("insufficient_balance", "balance too low for a devicebasedauth.org online decision", { shortfall_usd_micros: reserved.shortfall, required_microdollars: unitPrice });
    }
    if (reserved.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
    throw new ApiError("spend_cap_exceeded", `spend cap reached: ${reserved.cap}`, { cap: reserved.cap, remaining_usd_micros: reserved.remaining });
  }
  let result;
  try {
    const resource = p.dba.onlineResource(action, topic);
    result = await verifier.verifyOnline(outerAuthRequests.get(c.req.raw) ?? c.req.raw, {
      action: fullAction,
      ...(resource !== undefined ? { resource } : {}),
      body_sha256: bodySha256,
    });
  } catch {
    await acct.release(ref).catch(() => {});
    throw new ApiError("provider_unavailable", "could not reach devicebasedauth.org for an online decision", { code: "dba_unavailable" });
  }
  const decided = !relayRefused(result) && (result.status === 200 || result.status === 401 || result.status === 403);
  if (decided) await acct.settle(ref, unitPrice);
  else await acct.release(ref).catch(() => {});
  if (result.allow) return unitPrice;
  throwOnlineDenial(result, fullAction, topic, decided ? unitPrice : 0);
}

interface OnlineResult { status: number; code?: string; message?: string; reasons?: unknown[]; gate_request?: unknown; cost_microdollars?: unknown }

/**
 * Did DBA refuse this relay's own key instead of deciding about the caller? A decision always says
 * what it cost; an error, such as a key of an account that doesn't own the audience, only says why.
 */
const relayRefused = (result: OnlineResult) => !("cost_microdollars" in result) && result.message !== undefined && (result.status === 401 || result.status === 403);

/** Maps a non-allowing result from DBA's `/api/v1/authorize` to an ApiError (401/403/503). */
export function throwOnlineDenial(
  result: OnlineResult,
  fullAction: string,
  resource: string | undefined,
  costMicros: number,
): never {
  const decided = result.status === 200 || result.status === 401 || result.status === 403;
  const details = { cost_microdollars: costMicros };
  if (relayRefused(result)) {
    throw new ApiError("provider_unavailable", `devicebasedauth.org refused this relay's own key (${result.message}); its operator must check DBA_API_KEY`, { ...details, code: "dba_key_refused", dba_code: result.code ?? null });
  }
  if (result.code === "gate_pending") {
    throw new ApiError("forbidden", "waiting for this grant's devicebasedauth.org gate to approve; retry with a fresh DPoP proof", { ...details, code: "gate_pending", gate_request: result.gate_request });
  }
  if (!decided) {
    throw new ApiError("provider_unavailable", "devicebasedauth.org could not decide", { ...details, code: "dba_unavailable", dba_code: result.code ?? null });
  }
  if (result.status === 401) {
    throw new ApiError("unauthorized", result.message ?? "devicebasedauth.org refused the credential", { ...details, dba_code: result.code ?? null });
  }
  throw new ApiError("forbidden", `devicebasedauth.org did not allow ${fullAction}${resource ? ` on ${resource}` : ""}`, { ...details, code: "dba_denied", dba_code: result.code ?? "forbidden", reasons: result.reasons ?? [] });
}

/**
 * Authorizes `routing:write` on a single topic: offline when the grant allows it offline, falling
 * back to an online DBA decision when the grant requires online approval (e.g. step-up or gate).
 */
export async function authorizeTopicRouting(c: C, p: DbaDevicePrincipal, topic: string, bodySha256: string): Promise<number> {
  if (p.dba.allows("routing:write", topic)) return 0;
  if (p.dba.canRequestOnline("routing:write", topic)) return authorizeDbaOnline(c, p, "routing:write", topic, bodySha256);
  throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for ${DBA_NAMESPACE}:routing:write on ${topic}`, { required_scope: `${DBA_NAMESPACE}:routing:write` });
}

/**
 * Verifies that every topic subscribed to `endpointId` (at least one) is covered by `routing:write`
 * on this device's grant, so a topic-scoped grant can never mutate, verify, or delete an endpoint
 * shared with a topic outside its grant. Runs an online decision only if a topic's grant requires it.
 */
export async function authorizeEndpointRouting(c: C, p: DbaDevicePrincipal, endpointId: string, bodySha256: string): Promise<number> {
  const topics = await topicsForEndpoint(c.env, endpointId);
  const fullAction = `${DBA_NAMESPACE}:routing:write`;
  if (!topics.length) {
    throw new ApiError("forbidden", `endpoint ${endpointId} is not bound to any topic covered by ${fullAction}`, { required_scope: fullAction });
  }
  const needsOnline: string[] = [];
  for (const t of topics) {
    if (!p.dba.canRequestOnline("routing:write", t)) {
      throw new ApiError("forbidden", `endpoint ${endpointId} is used by ${t}, outside this credential's ${fullAction} grant`, { required_scope: fullAction });
    }
    if (!p.dba.allows("routing:write", t)) needsOnline.push(t);
  }
  if (!needsOnline.length) return 0;
  if (needsOnline.length > 1) {
    throw new ApiError("forbidden", `endpoint ${endpointId} is subscribed to multiple topics requiring online approval; unlink them individually first`, { required_scope: fullAction });
  }
  return authorizeDbaOnline(c, p, "routing:write", needsOnline[0]!, bodySha256);
}

/**
 * Checks that every topic currently subscribed to `endpointId` (at least one) is allowed by
 * `routing:write` offline (or equals `onlineTopic`, which will be checked online by the caller).
 */
export async function requireEndpointTopicsForInbound(env: Env, p: DbaDevicePrincipal, endpointId: string, onlineTopic: string): Promise<void> {
  const topics = await topicsForEndpoint(env, endpointId);
  const fullAction = `${DBA_NAMESPACE}:routing:write`;
  if (!topics.length) {
    throw new ApiError("forbidden", `endpoint ${endpointId} is not bound to any topic covered by ${fullAction}`, { required_scope: fullAction });
  }
  for (const t of topics) {
    if (t === onlineTopic ? !p.dba.canRequestOnline("routing:write", t) : !p.dba.allows("routing:write", t)) {
      throw new ApiError("forbidden", `endpoint ${endpointId} is used by ${t}, outside this credential's ${fullAction} grant`, { required_scope: fullAction });
    }
  }
}

/** True when `endpointId` is owned by this device or subscribed to at least one topic visible to its routing grant. */
export async function endpointVisibleToDevice(env: Env, p: DbaDevicePrincipal, endpointId: string, ownerDevice: string | null | undefined): Promise<boolean> {
  if (ownerDevice === p.deviceId) return true;
  const topics = await topicsForEndpoint(env, endpointId);
  return topics.some((t) => p.dba.allows("routing:read", t) || p.dba.canRequestOnline("routing:write", t));
}
