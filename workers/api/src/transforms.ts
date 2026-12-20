// Per-topic model transforms (devicebasedauth.org B17 VX10 site feature; its anthropic_integration
// §11.3 and openai_integration §11.4): an owner can have every unsigned, unencrypted message on a
// topic summarized, translated or classified before delivery, by a model of their choice, paid by
// their own devicebasedauth.org account and provider link. Each transform holds its own DBA
// credential (transform-keys.ts) that the owner approves on devicebasedauth.org for exactly one
// model with a monthly spend limit. Running one is transform-run.ts.
//
//   PUT    /v1/transforms?topic=…         set up (returns the approval link) or change one
//   POST   /v1/transforms/finish?topic=…  after approving on devicebasedauth.org
//   GET    /v1/transforms[?topic=…]       one, or all of the account's
//   DELETE /v1/transforms?topic=…         stop it and revoke its credential
//
// The same credential can also answer questions from the topic's recent messages (`ask`,
// topic-ask.ts); `kind: "none"` sets up only that, with no per-message transform.
// `kind: "moderate"` screens every unencrypted message (signed ones too) with OpenAI's free
// moderation in devicebasedauth.org's own OpenAI organization (DBA OA8,
// POST /api/v1/openai/moderations) and refuses what it flags; its credential names only that model
// and pays DBA's fee from the owner's balance (limits.payers ["balance"]), not a provider link.
import type { Context, Hono } from "hono";
import { actionPriceMicros } from "@subetha/pricing";
import prices from "@subetha/pricing/prices.json";
import type { PriceTable } from "@subetha/pricing";
import { isTopic } from "@subetha/sdk/protocol";
import { accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { enrollmentRequest, newIdentity, requireTransformKeys, pollEnrollment, renewCredential, revokeCredential, seal, startEnrollment, unseal, verifyCredential, type Access, type CredentialPayload } from "./transform-keys.ts";
import type { Env, Principal, TransformSummary } from "./types.ts";

export type Vars = { Bindings: Env; Variables: { principal: Principal } };
export type PrincipalFn = (c: Context<Vars>) => Promise<Principal>;
const PRICES = prices as unknown as PriceTable;
const RENEW_WITHIN_S = 7 * 86400;

/** devicebasedauth.org broker routes and grant resource prefixes by provider (DBA's FAMILIES). */
export const FAMILIES = {
  anthropic: { path: "/api/v1/claude/messages", resource: "claude" },
  openai: { path: "/api/v1/openai/responses", resource: "openai" },
  google: { path: "/api/v1/gemini/generate", resource: "gemini" },
} as const;
/** The moderation route and model (DBA OA8). */
export const MODERATION = { path: "/api/v1/openai/moderations", model: "omni-moderation-latest" } as const;

export interface TransformConfig {
  kind: TransformSummary["kind"] | "none";
  /** Who may ask questions of the topic's recent messages on this credential (topic-ask.ts). */
  ask?: "owner" | "readers";
  provider: TransformSummary["provider"];
  model: string;
  link?: string;
  instructions?: string;
  language?: string;
  labels?: string[];
  priorities?: Record<string, number>;
  on_failure: "deliver" | "reject";
  budget_usd_per_month: number;
  lifetime_days: number;
}

export interface TransformRow {
  topic: string; account_id: string; dba_account: string; state: string; config: string; jkt: string; sealed: string;
  enrollment_id: string | null; approval_url: string | null; enrollment_expires: number | null;
  cid: string | null; exp: number | null; status_uri: string | null; status_idx: number | null;
  last_error: string | null; created_at: number; updated_at: number;
}
import { ledgerRef } from "./ledger-refs.ts";

const KEYS = ["kind", "ask", "provider", "model", "link", "instructions", "language", "labels", "priorities", "on_failure", "budget_usd_per_month", "lifetime_days"];
const bad = (message: string) => new ApiError("bad_request", message);

/** Check a transform's settings; unknown members are refused. */
export function validateTransform(value: unknown): TransformConfig {
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("expected a transform object");
  const unknown = Object.keys(v).filter((k) => !KEYS.includes(k));
  if (unknown.length) throw bad(`unknown transform settings: ${unknown.join(", ")}`);
  if (!["summarize", "translate", "classify", "moderate", "none"].includes(v.kind as string)) throw bad("kind must be summarize, translate, classify, moderate or none");
  if (v.kind === "moderate") {
    if ((v.provider ?? "openai") !== "openai" || (v.model ?? MODERATION.model) !== MODERATION.model) throw bad(`moderate uses provider openai and model ${MODERATION.model} (OpenAI's free moderation, run by devicebasedauth.org)`);
    for (const k of ["ask", "link", "instructions"]) if (v[k] !== undefined) throw bad(`moderate takes no ${k}`);
    v.provider = "openai"; v.model = MODERATION.model;
  }
  if (v.ask !== undefined && v.ask !== "owner" && v.ask !== "readers") throw bad("ask must be owner (only you) or readers (anyone allowed to read the topic)");
  if (v.kind === "none" && v.ask === undefined) throw bad("kind none sets up only ask; set ask to owner or readers");
  if (!Object.hasOwn(FAMILIES, v.provider as string)) throw bad("provider must be anthropic, openai or google");
  if (typeof v.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v.model)) throw bad("model must be a model name such as claude-haiku-4-5 or gemini-2.5-flash");
  if (v.link !== undefined && (typeof v.link !== "string" || !/^lnk_[0-9A-Z]{16}$/.test(v.link))) throw bad("link must be a devicebasedauth.org provider link id (lnk_…)");
  if (v.instructions !== undefined && (typeof v.instructions !== "string" || v.instructions.length > 2000)) throw bad("instructions must be at most 2000 characters");
  const kind = v.kind as TransformConfig["kind"];
  if (kind === "translate" ? typeof v.language !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(v.language) : v.language !== undefined) throw bad("translate needs language (a language tag such as fr or pt-BR); other kinds take none");
  const label = /^[a-z0-9][a-z0-9_-]{0,39}$/;
  if (kind === "classify") {
    if (!Array.isArray(v.labels) || v.labels.length < 2 || v.labels.length > 20 || !v.labels.every((l) => typeof l === "string" && label.test(l)) || new Set(v.labels).size !== v.labels.length) throw bad("classify needs 2–20 distinct labels (lowercase letters, digits, - and _)");
    const p = v.priorities as Record<string, unknown> | undefined;
    if (p !== undefined && (!p || typeof p !== "object" || Array.isArray(p) || !Object.entries(p).every(([k, n]) => (v.labels as string[]).includes(k) && Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 5))) throw bad("priorities map labels to priorities 1–5");
  } else if (v.labels !== undefined || v.priorities !== undefined) throw bad("labels and priorities are for classify");
  if (v.on_failure !== undefined && (kind === "none" || (v.on_failure !== "deliver" && v.on_failure !== "reject"))) throw bad("on_failure must be deliver (the original, tagged transform-failed) or reject, and kind none takes none");
  const budget = v.budget_usd_per_month;
  if (typeof budget !== "number" || !(budget > 0) || budget > 1000 || Number(budget.toFixed(6)) !== budget) throw bad("budget_usd_per_month (devicebasedauth.org fees this transform may spend each month) must be more than 0 and at most 1000, in whole micro-dollars");
  const days = v.lifetime_days ?? 30;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 30) throw bad("lifetime_days must be 1–30 (the credential renews itself before it ends)");
  return {
    kind, ...(v.ask ? { ask: v.ask as TransformConfig["ask"] } : {}), provider: v.provider as TransformConfig["provider"], model: v.model, ...(v.link ? { link: v.link as string } : {}), ...(v.instructions ? { instructions: v.instructions as string } : {}),
    ...(kind === "translate" ? { language: v.language as string } : {}), ...(kind === "classify" ? { labels: v.labels as string[], ...(v.priorities ? { priorities: v.priorities as Record<string, number> } : {}) } : {}),
    on_failure: (v.on_failure as TransformConfig["on_failure"]) ?? "deliver", budget_usd_per_month: budget, lifetime_days: days as number,
  };
}

const accessOf = (c: TransformConfig): Access => ({ resource: `${FAMILIES[c.provider].resource}/${c.model}`, budget_usd_per_month: c.budget_usd_per_month, lifetime_seconds: c.lifetime_days * 86400, ...(c.kind === "moderate" ? { payers: ["balance"] } : {}) });
const sameAccess = (a: TransformConfig, b: TransformConfig) => JSON.stringify(accessOf(a)) === JSON.stringify(accessOf(b));
// What TopicDO keeps: null when there is no per-message transform (ask only), so publishing pays nothing extra.
const summaryOf = (c: TransformConfig): TransformSummary | null => (c.kind === "none" ? null : { kind: c.kind, provider: c.provider, model: c.model });

/** The public view: never the key, the poll token or the credential. */
export function transformView(row: TransformRow) {
  const config = JSON.parse(row.config) as TransformConfig;
  return {
    topic: row.topic, state: row.state, ...config,
    ...(row.state === "pending" ? { approval_url: row.approval_url, approval_expires_at: row.enrollment_expires } : {}),
    ...(row.cid ? { credential: { id: row.cid, expires_at: row.exp ? row.exp * 1000 : null } } : {}),
    ...(row.last_error ? { last_error: row.last_error } : {}), created_at: row.created_at, updated_at: row.updated_at,
  };
}

/** Charge one credential lifecycle step (transform_setup); also used by as_me endpoints (as-me.ts). */
export async function chargeSetup(env: Env, p: Principal, account: string, ref: string) {
  const price = actionPriceMicros(PRICES, "transform_setup", await accountTier(env, account));
  const token = p.kind === "token" ? p : null;
  const r = await accountStub(env, account).charge(price, ref, token?.tokenId ?? null, token ? { tokenDaily: token.caps.daily, tokenTotal: token.caps.total } : {});
  if (!r.ok) {
    if (r.code === "insufficient_balance") throw new ApiError("insufficient_balance", undefined, { required_microdollars: price });
    throw new ApiError(r.cap === "account_paused" ? "topic_paused" : "spend_cap_exceeded", r.cap === "account_paused" ? "account is paused" : `spend cap reached: ${r.cap}`);
  }
  return price;
}

async function ownedTopic(env: Env, account: string, topic: string | undefined): Promise<string> {
  if (!topic || !isTopic(topic)) throw new ApiError("invalid_topic", "?topic= must name one of your topics");
  const meta = await topicStub(env, topic).getMeta();
  if (!meta || meta.owner !== account) throw new ApiError("not_found", "no such topic in this account");
  return topic;
}

const getRow = (env: Env, topic: string) => env.DB.prepare("SELECT * FROM topic_transforms WHERE topic = ?").bind(topic).first<TransformRow>();

/** Stop a topic's transform and revoke its credential (also when the topic is deleted). */
export async function dropTransform(env: Env, topic: string, wait: (p: Promise<unknown>) => void = () => {}): Promise<boolean> {
  const row = await getRow(env, topic);
  if (!row) return false;
  await env.DB.prepare("DELETE FROM topic_transforms WHERE topic = ?").bind(topic).run();
  await topicStub(env, topic).setTransform(null);
  if (row.cid) wait(unseal(env, topic, row.sealed).then((s) => revokeCredential(env, s)).catch(() => false));
  return true;
}

async function activate(env: Env, row: TransformRow, credential: string, payload: CredentialPayload, config: TransformConfig) {
  const secret = await unseal(env, row.topic, row.sealed);
  const sealed = await seal(env, row.topic, { private_jwk: secret.private_jwk, credential });
  const s = payload.status.status_list;
  await env.DB.prepare("UPDATE topic_transforms SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, cid = ?, exp = ?, status_uri = ?, status_idx = ?, last_error = NULL, updated_at = ? WHERE topic = ?")
    .bind(sealed, payload.cid, payload.exp, s.uri, s.idx, Date.now(), row.topic).run();
  await topicStub(env, row.topic).setTransform(summaryOf(config));
}

export function registerTransformRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.put("/v1/transforms", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    requireTransformKeys(c.env);
    const topic = await ownedTopic(c.env, id, c.req.query("topic"));
    const config = validateTransform(await c.req.json().catch(() => null));
    const link = await c.env.DB.prepare("SELECT dba_account FROM dba_links WHERE account_id = ?").bind(id).first<{ dba_account: string }>();
    if (!link) throw new ApiError("forbidden", "link this account to devicebasedauth.org first (POST /v1/dba/link): transforms run on your own devicebasedauth.org account");
    const existing = await getRow(c.env, topic);
    const now = Date.now();
    const cost = await chargeSetup(c.env, p, id, ledgerRef("xfs", topic, now, crypto.randomUUID()));
    // Settings that do not change what the credential allows apply at once.
    if (existing?.state === "active" && existing.dba_account === link.dba_account && sameAccess(JSON.parse(existing.config) as TransformConfig, config)) {
      await c.env.DB.prepare("UPDATE topic_transforms SET config = ?, updated_at = ? WHERE topic = ?").bind(JSON.stringify(config), now, topic).run();
      await topicStub(c.env, topic).setTransform(summaryOf(config));
      await audit(c.env, id, actorOf(p), "transform.update", { topic, kind: config.kind, model: config.model });
      return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
    }
    const { jkt, secret } = await newIdentity();
    const access = accessOf(config);
    const enrollment = await startEnrollment(c.env, await enrollmentRequest(secret, access, link.dba_account, topic));
    // The old credential (if any) stops now; a new one needs the owner's approval.
    if (existing) await dropTransform(c.env, topic, (w) => c.executionCtx.waitUntil(w));
    await c.env.DB.prepare(`INSERT INTO topic_transforms (topic, account_id, dba_account, state, config, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(topic, id, link.dba_account, JSON.stringify(config), jkt, await seal(c.env, topic, { ...secret, poll_url: enrollment.poll_url }), enrollment.id, enrollment.approval_url, enrollment.expires_at, now, now).run();
    await audit(c.env, id, actorOf(p), "transform.request", { topic, kind: config.kind, provider: config.provider, model: config.model, budget_usd_per_month: config.budget_usd_per_month });
    return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost, next: "Approve on devicebasedauth.org (approval_url), then POST /v1/transforms/finish?topic=…" }, 202);
  });

  app.post("/v1/transforms/finish", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const topic = await ownedTopic(c.env, id, c.req.query("topic"));
    const row = await getRow(c.env, topic);
    if (!row) throw new ApiError("not_found", "this topic has no transform");
    if (row.state !== "pending") return c.json({ ...transformView(row), cost_microdollars: 0 });
    const cost = await chargeSetup(c.env, p, id, ledgerRef("xff", topic, row.enrollment_id, Date.now()));
    const secret = await unseal(c.env, topic, row.sealed);
    const polled = await pollEnrollment(c.env, secret.poll_url!);
    if (polled.status === "pending") return c.json({ ...transformView(row), cost_microdollars: cost });
    if (polled.status !== "approved") {
      await c.env.DB.prepare("UPDATE topic_transforms SET state = ?, updated_at = ? WHERE topic = ?").bind(polled.status, Date.now(), topic).run();
      return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
    }
    const config = JSON.parse(row.config) as TransformConfig;
    const payload = await verifyCredential(c.env, polled.credential!, { jkt: row.jkt, dbaAccount: row.dba_account, access: accessOf(config) });
    await activate(c.env, row, polled.credential!, payload, config);
    await audit(c.env, id, actorOf(p), "transform.activate", { topic, credential: payload.cid });
    return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
  });

  app.get("/v1/transforms", async (c) => {
    const id = requireAdmin(await principal(c));
    const topic = c.req.query("topic");
    if (topic !== undefined) {
      const row = await getRow(c.env, await ownedTopic(c.env, id, topic));
      if (!row) throw new ApiError("not_found", "this topic has no transform");
      return c.json(transformView(row));
    }
    const { results } = await c.env.DB.prepare("SELECT * FROM topic_transforms WHERE account_id = ? ORDER BY topic").bind(id).all<TransformRow>();
    return c.json({ transforms: results.map(transformView) });
  });

  app.delete("/v1/transforms", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const topic = await ownedTopic(c.env, id, c.req.query("topic"));
    if (!(await dropTransform(c.env, topic, (w) => c.executionCtx.waitUntil(w)))) throw new ApiError("not_found", "this topic has no transform");
    await audit(c.env, id, actorOf(p), "transform.delete", { topic });
    return c.json({ deleted: true });
  });
}

/**
 * Daily: renew credentials ending within a week (each renewal charged transform_setup), and
 * stop transforms whose credential ended or was refused renewal; the owner approves again.
 */
export async function renewTransforms(env: Env, now = Date.now(), limit = 50): Promise<{ renewed: number; stopped: number }> {
  const { results } = await env.DB.prepare("SELECT * FROM topic_transforms WHERE state = 'active' AND exp < ? ORDER BY exp LIMIT ?").bind(Math.floor(now / 1000) + RENEW_WITHIN_S, limit).all<TransformRow>();
  let renewed = 0; let stopped = 0;
  const stop = async (row: TransformRow, state: string, error: string) => {
    await env.DB.prepare("UPDATE topic_transforms SET state = ?, last_error = ?, updated_at = ? WHERE topic = ?").bind(state, error, now, row.topic).run();
    await topicStub(env, row.topic).setTransform(null);
    stopped++;
  };
  for (const row of results) {
    if (row.exp !== null && row.exp * 1000 <= now) { await stop(row, "expired", "the credential ended before it could be renewed"); continue; }
    const price = actionPriceMicros(PRICES, "transform_setup", await accountTier(env, row.account_id));
    const paid = await accountStub(env, row.account_id).charge(price, ledgerRef("xfr", row.topic, row.exp), null, {}, true);
    if (!paid.ok) { await env.DB.prepare("UPDATE topic_transforms SET last_error = ?, updated_at = ? WHERE topic = ?").bind("renewal waits for funds", now, row.topic).run(); continue; }
    const secret = await unseal(env, row.topic, row.sealed);
    const result = await renewCredential(env, secret, row.cid!);
    if (result.status === "refused") { await stop(row, "needs_approval", "devicebasedauth.org refused the renewal; set the transform up again"); continue; }
    if (result.status !== "renewed") { await env.DB.prepare("UPDATE topic_transforms SET last_error = ?, updated_at = ? WHERE topic = ?").bind("renewal failed; retrying tomorrow", now, row.topic).run(); continue; }
    try {
      const config = JSON.parse(row.config) as TransformConfig;
      const payload = await verifyCredential(env, result.credential, { jkt: row.jkt, dbaAccount: row.dba_account, access: accessOf(config) }, { cid: row.cid!, exp: row.exp! });
      await activate(env, row, result.credential, payload, config);
      renewed++;
    } catch {
      await stop(row, "needs_approval", "the renewed credential did not match this transform; set it up again");
    }
  }
  return { renewed, stopped };
}
