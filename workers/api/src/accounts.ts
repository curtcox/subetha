// Account directory (D1) helpers.
import { signinQueries } from "./account-signins.ts";
import { validReports } from "./report-policy.ts";
import { topicNameQueries } from "./names.ts";
import { accountOfKey } from "./caller-key.ts";
import { HANDLE_RE, isTopic, TRANSPORTS, ulid, type Transport } from "@subetha/sdk/protocol";
import { tierFor } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import type { Env, TopicMeta, TopicPolicy } from "./types.ts";
import { DEAD_LETTER_REASONS } from "./model.ts";
import { agentVia } from "./agent-traffic.ts";
import { accountView, payerOf } from "./tally.ts";
import { topicQueries } from "./topic-queries.ts";

export interface AccountRow { id: string; handle: string | null; /** Its own handle before that moved to another account. */ former_handle?: string | null; /** Every handle it holds, as JSON (getAccount). */ handles?: string | null; /** The account it was brought into, if it is closed. */ merged_into?: string | null; email: string | null; topups_12mo_micros: number; daily_cap_micros: number | null; monthly_cap_micros?: number | null; allow_transports?: string | null; deny_transports?: string | null; oauth_daily_cap_micros?: number | null; mcp_confirm_above_micros?: number | null; telephony_countries?: string | null; stripe_customer_id?: string | null; auto_recharge?: string | null; paused: number; created_at: number }

export function accountTransportsOf(acct: AccountRow | null): { allow: Transport[] | null; deny: Transport[] | null } {
  return {
    allow: acct?.allow_transports ? (JSON.parse(acct.allow_transports) as Transport[]) : null,
    deny: acct?.deny_transports ? (JSON.parse(acct.deny_transports) as Transport[]) : null,
  };
}

/** Propagates the account's transport allow/deny lists to all of its topics' Durable Objects. */
export async function syncAccountTopics(env: Env, accountId: string, allow: Transport[] | null, deny: Transport[] | null) {
  const { results } = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const r of results) await topicStub(env, r.name).setAccountTransports(allow, deny);
}

/** Propagates the account's pricing tier to all of its topics' Durable Objects (PLAN §8, rule 7). */
async function syncAccountTier(env: Env, accountId: string, tier: string) {
  const { results } = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const r of results) await topicStub(env, r.name).setTier(tier);
}

/** Propagates the account kill-switch state to all of its topics' Durable Objects and closes streams / returns leases when paused. */
export async function syncAccountPaused(env: Env, accountId: string, paused: boolean) {
  const { results } = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const r of results) await topicStub(env, r.name).setAccountPaused(paused);
}

/** Flushes active credit leases on all topics owned by an account (e.g. after tightening account spend caps). */
export async function flushAccountTopicLeases(env: Env, accountId: string) {
  const { results } = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const r of results) await topicStub(env, r.name).flushLeases();
}

/** Current volume-discount tier for an account (from cached account row). */
export async function accountTier(env: Env, accountId: string): Promise<string> {
  const acct = await getAccount(env, accountId);
  return tierFor(PRICES, acct?.topups_12mo_micros ?? 0);
}

/**
 * Refreshes rolling 12-month top-ups from tally (`topups_12mo_microdollars` of the paying DBA
 * account, tally T13), updates accounts.topups_12mo_micros, and propagates any tier change to every
 * topic owned by the account. An omitted total revokes sharing and clears the cache;
 * when tally cannot be asked the stored value stays.
 */
export async function recomputeAccountTopups12mo(
  env: Env,
  accountId: string,
  _now = Date.now(),
): Promise<{ topups12mo: number; tier: string; tierChanged: boolean }> {
  const prevRow = await env.DB.prepare("SELECT topups_12mo_micros FROM accounts WHERE id = ?").bind(accountId).first<{ topups_12mo_micros: number }>();
  const prev = Number(prevRow?.topups_12mo_micros ?? 0);
  const payer = await payerOf(env, accountId);
  const view = payer ? await accountView(env, payer) : null;
  const reported = view?.topups_12mo_microdollars;
  const next = view && !Object.hasOwn(view, "topups_12mo_microdollars")
    ? 0 : Number.isSafeInteger(reported) ? Math.max(0, reported as number) : prev;
  const prevTier = tierFor(PRICES, prev);
  const nextTier = tierFor(PRICES, next);
  if (next !== prev) {
    await env.DB.prepare("UPDATE accounts SET topups_12mo_micros = ? WHERE id = ?").bind(next, accountId).run();
    await invalidateAccount(env, accountId);
  }
  const tierChanged = nextTier !== prevTier;
  if (tierChanged) {
    await syncAccountTier(env, accountId, nextTier);
    await audit(env, accountId, "system", "account.tier_changed", { from: prevTier, to: nextTier, topups_12mo_micros: next });
  }
  return { topups12mo: next, tier: nextTier, tierChanged };
}

/** Limit for handles besides the account's primary, including transferred handles. */
export const MAX_OTHER_HANDLES = 5;

const RESERVED_HANDLES = new Set(["admin", "api", "subetha", "root", "system", "support", "help", "www", "mail", "docs", "console", "status", "billing", "security", "abuse", "ntfy", "mcp", "v1", "me", "here", "channel", "everyone", "chat", "workspaces", "mechanisms", "operator", "search"]);

export async function getAccount(env: Env, id: string): Promise<AccountRow | null> {
  const key = `acct:${id}`;
  const cached = await env.CACHE.get<AccountRow>(key, "json");
  if (cached) return cached;
  const row = await env.DB.prepare("SELECT a.*, (SELECT json_group_array(h.handle) FROM handles h WHERE h.account_id = a.id) AS handles FROM accounts a WHERE a.id = ?").bind(id).first<AccountRow>();
  if (row) await env.CACHE.put(key, JSON.stringify(row), { expirationTtl: 300 });
  return row;
}

export async function invalidateAccount(env: Env, id: string) {
  await env.CACHE.delete(`acct:${id}`);
}

export const isReservedHandle = (h: string) => RESERVED_HANDLES.has(h);

export function validateHandle(h: unknown): string {
  if (typeof h !== "string" || !HANDLE_RE.test(h)) throw new ApiError("bad_request", "handle must match [a-z0-9][a-z0-9-]{0,38} (no trailing dash)");
  if (RESERVED_HANDLES.has(h)) throw new ApiError("conflict", "handle is reserved");
  return h;
}

export async function handleAvailable(env: Env, handle: string): Promise<boolean> {
  return !(await accountQueries.idByHandle(env.DB).bind(handle).first());
}

/** What @me/ stands for: the account's handle, or the one it had before that moved to another account. */
export const meHandle = (acct: AccountRow | null): string | null => acct?.handle ?? acct?.former_handle ?? null;

/** The handles whose topics an account may make: its own and any that moved to it. */
export function heldHandles(acct: AccountRow | null): string[] {
  const all = JSON.parse(acct?.handles ?? "[]") as string[];
  return acct?.handle && !all.includes(acct.handle) ? [acct.handle, ...all] : all;
}

const holdHandle = (env: Env, handle: string, id: string, now: number) =>
  env.DB.prepare("INSERT INTO handles (handle, account_id, added_at) VALUES (?, ?, ?)").bind(handle, id, now);

/** Closes an account that became part of another. */
export async function setMergedInto(env: Env, id: string, into: string): Promise<void> {
  await env.DB.prepare("UPDATE accounts SET merged_into = ? WHERE id = ?").bind(into, id).run();
  await invalidateAccount(env, id);
}

/** What someone who still signs in to such an account is told. */
export async function mergedError(env: Env, into: string): Promise<ApiError> {
  const handle = meHandle(await getAccount(env, into));
  return new ApiError("forbidden", `this account is now part of ${handle ? `@${handle}` : into}: sign in with one of that account's other sign-ins`, { code: "account_merged" });
}

/** Gives an account its handle, once. */
export async function setHandle(env: Env, id: string, handle: string): Promise<void> {
  if (meHandle(await getAccount(env, id))) throw new ApiError("conflict", "handle can't be changed once set");
  await env.DB.batch([holdHandle(env, handle, id, Date.now()), env.DB.prepare("UPDATE accounts SET handle = ? WHERE id = ?").bind(handle, id)]).catch((e) => {
    throw String(e).includes("UNIQUE") ? new ApiError("conflict", "handle taken") : e;
  });
}

/**
 * Moves a handle from one account to another. It becomes the receiver's own if that has none, and
 * wouldn't change what @me/ means there. The giver has none after it, but @me/ goes on meaning it.
 */
export async function moveHandleRow(env: Env, handle: string, from: string, to: string): Promise<void> {
  const db = env.DB;
  await db.batch([
    db.prepare("UPDATE handles SET account_id = ?3 WHERE handle = ?1 AND account_id = ?2").bind(handle, from, to),
    db.prepare("UPDATE accounts SET handle = NULL, former_handle = ?1 WHERE id = ?2 AND handle = ?1").bind(handle, from),
    db.prepare("UPDATE accounts SET handle = ?1, former_handle = NULL WHERE id = ?2 AND handle IS NULL AND (former_handle IS NULL OR former_handle = ?1)").bind(handle, to),
  ]);
  await Promise.all([invalidateAccount(env, from), invalidateAccount(env, to)]);
}

export async function createAccount(env: Env, opts: { handle: string | null; clerkId: string | null; email?: string | null }): Promise<AccountRow> {
  const id = `acct_${ulid()}`;
  const row: AccountRow = { id, handle: opts.handle, email: opts.email ?? null, topups_12mo_micros: 0, daily_cap_micros: null, paused: 0, created_at: Date.now() };
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts (id, handle, email, created_at) VALUES (?, ?, ?, ?)").bind(id, row.handle, row.email, row.created_at),
      ...(row.handle ? [holdHandle(env, row.handle, id, row.created_at)] : []),
      ...(opts.clerkId ? [signinQueries.insert(env.DB).bind(opts.clerkId, id, row.email, row.created_at)] : []),
    ]);
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new ApiError("conflict", "handle or account already exists");
    throw e;
  }
  return row;
}

/** Who may create a topic by publishing to it: the namespace owner, a global name's owner (names.ts), or anyone authenticated for secret topics. */
export async function autoCreateOwnerFor(env: Env, accountId: string | null, topic: string): Promise<string | null> {
  if (!accountId) return null;
  if (topic.startsWith("t_")) return accountId;
  if (!topic.startsWith("@")) {
    const row = await topicNameQueries.ownerOf(env.DB).bind(topic).first<{ owner_account_id: string | null }>();
    return row?.owner_account_id === accountId ? accountId : null;
  }
  return heldHandles(await getAccount(env, accountId)).includes(topic.slice(1, topic.indexOf("/"))) ? accountId : null;
}

export async function recordTopic(env: Env, meta: TopicMeta) {
  await topicQueries.upsert(env.DB)
    .bind(meta.name, meta.owner, JSON.stringify(meta.policy), meta.created_at).run();
}

export async function audit(env: Env, accountId: string, actor: string, action: string, detail?: unknown) {
  // A caller's key (`<account>:<credential>`, caller-key.ts) is logged under its account.
  accountId = accountOfKey(accountId);
  // A row written during an agent browser's request names the agent (DBA B17 VX13; agent-traffic.ts).
  const via = agentVia();
  const plain = detail !== null && typeof detail === "object" && !Array.isArray(detail);
  const full = via ? { ...(plain ? detail as Record<string, unknown> : detail === undefined ? {} : { detail }), via } : detail;
  await env.DB.prepare("INSERT INTO audit_log (account_id, actor, action, detail, time) VALUES (?, ?, ?, ?, ?)")
    .bind(accountId, actor, action, full === undefined ? null : JSON.stringify(full), Date.now()).run();
}

const STRS = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string"));
const TRANSPORT_LIST = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === "string" && (TRANSPORTS as readonly string[]).includes(x)));
const NUM = (v: unknown) => v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
const POS = (v: unknown) => v === undefined || (typeof v === "number" && Number.isSafeInteger(v) && v >= 1);
const BOOL = (v: unknown) => v === undefined || typeof v === "boolean";
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function validMinPriority(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!(TRANSPORTS as readonly string[]).includes(k)) return false;
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1 || val > 5) return false;
  }
  return true;
}

function validQuietHours(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const q = v as { start?: unknown; end?: unknown; tz?: unknown };
  if (typeof q.start !== "string" || !HHMM.test(q.start) || typeof q.end !== "string" || !HHMM.test(q.end)) return false;
  if (q.tz !== undefined) {
    if (typeof q.tz !== "string" || !q.tz || q.tz.length > 64) return false;
    try { new Intl.DateTimeFormat("en-US", { timeZone: q.tz }); } catch { return false; }
  }
  return true;
}

export function validatePolicy(p: unknown): TopicPolicy {
  if (typeof p !== "object" || p === null || Array.isArray(p)) throw new ApiError("bad_request", "policy must be an object");
  const x = p as Record<string, unknown>;
  const checks: [string, (v: unknown) => boolean][] = [
    ["public_publish", BOOL], ["public_read", BOOL], ["require_signature", BOOL], ["paused", BOOL],
    ["anon_rate_per_min", NUM], ["anon_daily_cap_micros", NUM], ["rate_per_min", POS], ["burst", POS],
    ["max_cost_per_message_micros", NUM], ["daily_cap_micros", NUM], ["monthly_cap_micros", NUM], ["retention_s", NUM],
    ["allowed_publishers", STRS], ["email_senders", STRS], ["allowed_readers", STRS], ["allow_transports", TRANSPORT_LIST], ["deny_transports", TRANSPORT_LIST],
    ["min_priority", validMinPriority],
    ["quiet_hours", validQuietHours],
    ["dead_letter", (v) => v === undefined || (typeof v === "string" && isTopic(v))],
    ["dead_letter_on", (v) => v === undefined || (Array.isArray(v) && v.length > 0 && v.every((r) => (DEAD_LETTER_REASONS as readonly unknown[]).includes(r)))],
    ["reports", validReports],
    ["dead_letter_per_hour", (v) => v === undefined || (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 600)],
  ];
  for (const [k, ok] of checks) if (!ok(x[k])) throw new ApiError("bad_request", `invalid policy field: ${k}`);
  const known = new Set(checks.map(([k]) => k));
  for (const k of Object.keys(x)) if (!known.has(k)) throw new ApiError("bad_request", `unknown policy field: ${k}`);
  return x as TopicPolicy;
}

// Reusable D1 statements for callers that bind parameters or build a batch.
export const accountQueries = {
  updateDailyCap: (db: D1Database) => db.prepare("UPDATE accounts SET daily_cap_micros = ? WHERE id = ?"),
  updateMonthlyCap: (db: D1Database) => db.prepare("UPDATE accounts SET monthly_cap_micros = ? WHERE id = ?"),
  updateAllowedTransports: (db: D1Database) => db.prepare("UPDATE accounts SET allow_transports = ? WHERE id = ?"),
  updateDeniedTransports: (db: D1Database) => db.prepare("UPDATE accounts SET deny_transports = ? WHERE id = ?"),
  updatePaused: (db: D1Database) => db.prepare("UPDATE accounts SET paused = ? WHERE id = ?"),
  updateOAuthDailyCap: (db: D1Database) => db.prepare("UPDATE accounts SET oauth_daily_cap_micros = ? WHERE id = ?"),
  updateMcpConfirmAbove: (db: D1Database) => db.prepare("UPDATE accounts SET mcp_confirm_above_micros = ? WHERE id = ?"),
  updateTelephonyCountries: (db: D1Database) => db.prepare("UPDATE accounts SET telephony_countries = ? WHERE id = ?"),
  controls: (db: D1Database) => db.prepare("SELECT paused, daily_cap_micros, monthly_cap_micros FROM accounts WHERE id = ?"),
  frozenSince: (db: D1Database) => db.prepare("SELECT frozen_since FROM accounts WHERE id = ?"),
  clearFreezeIfSet: (db: D1Database) => db.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ? AND frozen_since IS NOT NULL"),
  updateEmail: (db: D1Database) => db.prepare("UPDATE accounts SET email = ? WHERE id = ?"),
  pauseAndDisableRecharge: (db: D1Database) => db.prepare("UPDATE accounts SET paused = 1, auto_recharge = NULL WHERE id = ?"),
  oauthDailyCap: (db: D1Database) => db.prepare("SELECT oauth_daily_cap_micros FROM accounts WHERE id = ?"),
  handleAndOAuthDailyCap: (db: D1Database) => db.prepare("SELECT handle, oauth_daily_cap_micros FROM accounts WHERE id = ?"),
  deleteById: (db: D1Database) => db.prepare("DELETE FROM accounts WHERE id = ?"),
  releaseHandles: (db: D1Database) => db.prepare("DELETE FROM handles WHERE account_id = ?"),
  telephonyCountries: (db: D1Database) => db.prepare("SELECT telephony_countries FROM accounts WHERE id = ?"),
  accountsWithPayerOrTopups: (db: D1Database) => db.prepare(
    "SELECT account_id FROM dba_links UNION SELECT id FROM accounts WHERE topups_12mo_micros > 0"
  ),
  clearFreeze: (db: D1Database) => db.prepare("UPDATE accounts SET frozen_since = NULL WHERE id = ?"),
  initRentBilledThrough: (db: D1Database) => db.prepare(
    "UPDATE accounts SET rent_billed_through = ? WHERE id = ? AND rent_billed_through IS NULL"
  ),
  updateRentBilledThrough: (db: D1Database) => db.prepare("UPDATE accounts SET rent_billed_through = ? WHERE id = ?"),
  freeze: (db: D1Database) => db.prepare("UPDATE accounts SET frozen_since = ? WHERE id = ?"),
  delegatedRentDevices: (db: D1Database) => db.prepare(
    `WITH candidates AS (
    SELECT d.*, COALESCE(d.dba_device, d.id) AS logical_id,
    ROW_NUMBER() OVER (PARTITION BY d.account_id, COALESCE(d.dba_device, d.id)
    ORDER BY d.dba_expires_at DESC, d.created_at DESC, d.id) AS rank
    FROM devices d WHERE d.revoked_at IS NULL AND (d.dba_device IS NOT NULL OR d.dba_credential IS NOT NULL)
    ) SELECT d.*, a.topups_12mo_micros,
    0 AS endpoints
    FROM candidates d JOIN accounts a ON a.id = d.account_id WHERE d.rank = 1`
  ),
  deliveryControls: (db: D1Database) => db.prepare("SELECT paused, frozen_since, telephony_countries FROM accounts WHERE id = ?"),
  mcpConfirmAbove: (db: D1Database) => db.prepare("SELECT mcp_confirm_above_micros AS v FROM accounts WHERE id = ?"),
  idByHandle: (db: D1Database) => db.prepare("SELECT account_id AS id FROM handles WHERE handle = ?"),
};

/** Reads of audit_log (audit() writes it). */
export const auditQueries = {
  page: (db: D1Database) => db.prepare("SELECT id, actor, action, detail, time FROM audit_log WHERE account_id = ? AND id < ? ORDER BY id DESC LIMIT ?"),
  exportForAccount: (db: D1Database) => db.prepare("SELECT id, actor, action, detail, time FROM audit_log WHERE account_id = ? ORDER BY id DESC LIMIT 5000"),
};
