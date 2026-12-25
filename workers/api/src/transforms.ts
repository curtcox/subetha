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
import { transformQueries } from "./transform-queries.ts";
import type { Hono } from "hono";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { isTopic } from "@subetha/sdk/protocol";
import { dbaLinkQueries } from "./dba-links.ts";
import { accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { beginEnrollment, DBA_LINK_ID, delegatedView, finishEnrollment, lifetimeDays, monthlyBudget, RENEW_WITHIN_S, renewDelegated, revokeDelegated, type DelegatedRow, type IssuedCredential } from "./delegated-credentials.ts";
import { requireTransformKeys, type Access } from "./transform-keys.ts";
import type { Env, Principal, TransformSummary } from "./types.ts";
import { resolveMe } from "./me-topic.ts";
import { ledgerRef } from "./ledger-refs.ts";
import type { PrincipalFn, Vars } from "./http.ts";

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

export interface TransformRow extends DelegatedRow { topic: string; config: string; status_uri: string | null; status_idx: number | null }

const KEYS = ["kind", "ask", "provider", "model", "link", "instructions", "language", "labels", "priorities", "on_failure", "budget_usd_per_month", "lifetime_days"];
const bad = (message: string) => new ApiError("bad_request", message);

/** Check a transform's settings; unknown members are refused. */
function validateTransform(value: unknown): TransformConfig {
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
  if (v.link !== undefined && (typeof v.link !== "string" || !DBA_LINK_ID.test(v.link))) throw bad("link must be a devicebasedauth.org provider link id (lnk_…)");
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
  const budget_usd_per_month = monthlyBudget(v.budget_usd_per_month, 1000, "devicebasedauth.org fees this transform may spend each month");
  const lifetime_days = lifetimeDays(v.lifetime_days);
  return {
    kind, ...(v.ask ? { ask: v.ask as TransformConfig["ask"] } : {}), provider: v.provider as TransformConfig["provider"], model: v.model, ...(v.link ? { link: v.link as string } : {}), ...(v.instructions ? { instructions: v.instructions as string } : {}),
    ...(kind === "translate" ? { language: v.language as string } : {}), ...(kind === "classify" ? { labels: v.labels as string[], ...(v.priorities ? { priorities: v.priorities as Record<string, number> } : {}) } : {}),
    on_failure: (v.on_failure as TransformConfig["on_failure"]) ?? "deliver", budget_usd_per_month, lifetime_days,
  };
}

const accessOf = (c: TransformConfig): Access => ({ resource: `${FAMILIES[c.provider].resource}/${c.model}`, budget_usd_per_month: c.budget_usd_per_month, lifetime_seconds: c.lifetime_days * 86400, ...(c.kind === "moderate" ? { payers: ["balance"] } : {}) });
const sameAccess = (a: TransformConfig, b: TransformConfig) => JSON.stringify(accessOf(a)) === JSON.stringify(accessOf(b));
// What TopicDO keeps: null when there is no per-message transform (ask only), so publishing pays nothing extra.
const summaryOf = (c: TransformConfig): TransformSummary | null => (c.kind === "none" ? null : { kind: c.kind, provider: c.provider, model: c.model });

const transformView = (row: TransformRow) => ({ topic: row.topic, ...(JSON.parse(row.config) as TransformConfig), ...delegatedView(row) });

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

async function ownedTopic(env: Env, p: Principal, account: string, named: string | undefined): Promise<string> {
  const topic = await resolveMe(env, p, named);
  if (!topic || !isTopic(topic)) throw new ApiError("invalid_topic", "?topic= must name one of your topics");
  const meta = await topicStub(env, topic).getMeta();
  if (!meta || meta.owner !== account) throw new ApiError("not_found", "no such topic in this account");
  return topic;
}

const getRow = (env: Env, topic: string) => transformQueries.byTopic(env.DB).bind(topic).first<TransformRow>();

/** Stop a topic's transform and revoke its credential (also when the topic is deleted). */
export async function dropTransform(env: Env, topic: string, wait: (p: Promise<unknown>) => void = () => {}): Promise<boolean> {
  const row = await getRow(env, topic);
  if (!row) return false;
  await transformQueries.deleteByTopic(env.DB).bind(topic).run();
  await topicStub(env, topic).setTransform(null);
  wait(revokeDelegated(env, topic, row));
  return true;
}

/** The transform of a topic that moves to another account: its credential ends, its settings go along. */
export async function handOverTransform(env: Env, topic: string, from: string, to: string): Promise<void> {
  const row = await getRow(env, topic);
  if (row?.account_id !== from) return;
  await revokeDelegated(env, topic, row);
  await transformQueries.changeAccount(env.DB).bind(topic, from, to, Date.now()).run();
}

async function activate(env: Env, row: TransformRow, { sealed, payload }: IssuedCredential, config: TransformConfig) {
  const s = payload.status.status_list;
  await transformQueries.activate(env.DB)
    .bind(sealed, payload.cid, payload.exp, s.uri, s.idx, Date.now(), row.topic).run();
  await topicStub(env, row.topic).setTransform(summaryOf(config));
}

export function registerTransformRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.put("/v1/transforms", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    requireTransformKeys(c.env);
    const topic = await ownedTopic(c.env, p, id, c.req.query("topic"));
    const config = validateTransform(await c.req.json().catch(() => null));
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(id).first<{ dba_account: string }>();
    if (!link) throw new ApiError("forbidden", "link this account to devicebasedauth.org first (POST /v1/dba/link): transforms run on your own devicebasedauth.org account");
    const existing = await getRow(c.env, topic);
    const now = Date.now();
    const cost = await chargeSetup(c.env, p, id, ledgerRef("xfs", topic, now, crypto.randomUUID()));
    // Settings that do not change what the credential allows apply at once.
    if (existing?.state === "active" && existing.dba_account === link.dba_account && sameAccess(JSON.parse(existing.config) as TransformConfig, config)) {
      await transformQueries.setConfig(c.env.DB).bind(JSON.stringify(config), now, topic).run();
      await topicStub(c.env, topic).setTransform(summaryOf(config));
      await audit(c.env, id, actorOf(p), "transform.update", { topic, kind: config.kind, model: config.model });
      return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
    }
    const enrollment = await beginEnrollment(c.env, topic, accessOf(config), link.dba_account, `subetha.us topic ${topic} transform`);
    // The old credential (if any) stops now; a new one needs the owner's approval.
    if (existing) await dropTransform(c.env, topic, (w) => c.executionCtx.waitUntil(w));
    await transformQueries.insertPending(c.env.DB)
      .bind(topic, id, link.dba_account, JSON.stringify(config), ...enrollment, now, now).run();
    await audit(c.env, id, actorOf(p), "transform.request", { topic, kind: config.kind, provider: config.provider, model: config.model, budget_usd_per_month: config.budget_usd_per_month });
    return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost, next: "Approve on devicebasedauth.org (approval_url), then POST /v1/transforms/finish?topic=…" }, 202);
  });

  app.post("/v1/transforms/finish", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const topic = await ownedTopic(c.env, p, id, c.req.query("topic"));
    const row = await getRow(c.env, topic);
    if (!row) throw new ApiError("not_found", "this topic has no transform");
    if (row.state !== "pending") return c.json({ ...transformView(row), cost_microdollars: 0 });
    const cost = await chargeSetup(c.env, p, id, ledgerRef("xff", topic, row.enrollment_id, Date.now()));
    const config = JSON.parse(row.config) as TransformConfig;
    const done = await finishEnrollment(c.env, topic, row, accessOf(config));
    if (done.status === "pending") return c.json({ ...transformView(row), cost_microdollars: cost });
    if (done.status !== "approved") {
      await transformQueries.setState(c.env.DB).bind(done.status, Date.now(), topic).run();
      return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
    }
    await activate(c.env, row, done, config);
    await audit(c.env, id, actorOf(p), "transform.activate", { topic, credential: done.payload.cid });
    return c.json({ ...transformView((await getRow(c.env, topic))!), cost_microdollars: cost });
  });

  app.get("/v1/transforms", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const topic = c.req.query("topic");
    if (topic !== undefined) {
      const row = await getRow(c.env, await ownedTopic(c.env, p, id, topic));
      if (!row) throw new ApiError("not_found", "this topic has no transform");
      return c.json(transformView(row));
    }
    const { results } = await transformQueries.listForAccount(c.env.DB).bind(id).all<TransformRow>();
    return c.json({ transforms: results.map(transformView) });
  });

  app.delete("/v1/transforms", async (c) => {
    const p = await principal(c);
    const id = requireAdmin(p);
    const topic = await ownedTopic(c.env, p, id, c.req.query("topic"));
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
  const { results } = await transformQueries.dueForRenewal(env.DB).bind(Math.floor(now / 1000) + RENEW_WITHIN_S, limit).all<TransformRow>();
  let renewed = 0; let stopped = 0;
  const stop = async (row: TransformRow, state: string, error: string) => {
    await transformQueries.stop(env.DB).bind(state, error, now, row.topic).run();
    await topicStub(env, row.topic).setTransform(null);
    stopped++;
  };
  for (const row of results) {
    if (row.exp !== null && row.exp * 1000 <= now) { await stop(row, "expired", "the credential ended before it could be renewed"); continue; }
    const price = actionPriceMicros(PRICES, "transform_setup", await accountTier(env, row.account_id));
    const paid = await accountStub(env, row.account_id).charge(price, ledgerRef("xfr", row.topic, row.exp), null, {}, true);
    if (!paid.ok) { await transformQueries.setLastError(env.DB).bind("renewal waits for funds", now, row.topic).run(); continue; }
    const config = JSON.parse(row.config) as TransformConfig;
    const result = await renewDelegated(env, row.topic, row, accessOf(config));
    if (result.status === "refused") { await stop(row, "needs_approval", "devicebasedauth.org refused the renewal; set the transform up again"); continue; }
    if (result.status === "mismatch") { await stop(row, "needs_approval", "the renewed credential did not match this transform; set it up again"); continue; }
    if (result.status !== "renewed") { await transformQueries.setLastError(env.DB).bind("renewal failed; retrying tomorrow", now, row.topic).run(); continue; }
    await activate(env, row, result, config);
    renewed++;
  }
  return { renewed, stopped };
}
