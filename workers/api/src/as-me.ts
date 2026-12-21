// `as_me` endpoints (devicebasedauth.org B17 VX11; its microsoft_integration MS6, google GO6,
// github GH6): a webhook endpoint that delivers by posting *as the owner* to a Teams channel, a
// Google Chat space, a GitHub issue (a comment, a new issue, a check run or a repository_dispatch),
// or by sending mail from their Outlook or Gmail, through DBA's
// grant-enforcing vendor proxy. Each endpoint holds its own DBA credential (transform-keys.ts),
// approved by the owner on devicebasedauth.org for exactly one vendor action on one resource with
// a monthly spend limit; subetha never holds a vendor token.
//
//   POST /v1/endpoints/as-me                 set one up (returns the approval link)
//   POST /v1/endpoints/:id/as-me/finish      after approving; the endpoint is then verified
//
// `app` mode (DBA B16 GO6, its google_integration §10.1) uses the same machinery: a
// `google_chat_app` endpoint posts into a Google Chat space as devicebasedauth.org's own Chat app.
// The space must be bound to the owner's DBA account by `/subetha subscribe <topic>` run in it;
// the credential allows only dba:chat:send on that space id.
//
//   POST /v1/endpoints/app                   set one up; finish with …/as-me/finish as above
//   GET  /v1/endpoints/:id/as-me             its credential's state
//   DELETE /v1/endpoints/:id                 (endpoint-routes.ts) removes it and revokes the credential
import { dbaLinkQueries } from "./dba-links.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import type { Context, Hono } from "hono";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { syncTopicSubscriptions } from "./endpoint-model.ts";
import { dbaIssuer } from "./dba.ts";
import { chatPayload, neutral } from "./delivery/chat-webhooks.ts";
import { EMAIL_RE } from "./delivery/email.ts";
import { httpFailure, PermanentError, renderText, type EndpointRow } from "./delivery/senders.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import { enrollmentRequest, newIdentity, pollEnrollment, renewCredential, requireTransformKeys, revokeCredential, seal, signedFetch, startEnrollment, unseal, verifyCredential, type Access, type CredentialPayload } from "./transform-keys.ts";
import { chargeSetup } from "./transforms.ts";
import type { DeliveryJob, Env } from "./types.ts";
import { ledgerRef } from "./ledger-refs.ts";
import type { PrincipalFn, Vars } from "./http.ts";

const RENEW_WITHIN_S = 7 * 86400;
// Path-safe without encoding (Teams channel ids are like 19:abc@thread.tacv2), so the grant's
// resource and the proxied path name the same thing.
const ID = /^[A-Za-z0-9._:@=-]{1,200}$/;

type Target = Record<string, string | string[] | number>;
interface Mode {
  vendor: "microsoft" | "google" | "github"; audience: string; action: string; fields: string[]; resource: (t: Target) => string; path: (t: Target) => string;
  /** `app` modes post as devicebasedauth.org's own app, at `url` (under the DBA issuer) instead of the vendor proxy. */
  format?: "app"; url?: (t: Target) => string;
}

/** Each mode: its vendor, the one action and resource the credential is for, and the proxied path. */
const AS_ME_MODES: Record<string, Mode> = {
  teams: { vendor: "microsoft", audience: "graph.microsoft.com", action: "ms:teams:send", fields: ["team", "channel"], resource: (t) => `channel:${t.team}/${t.channel}`, path: (t) => `teams/${t.team}/channels/${t.channel}/messages` },
  google_chat: { vendor: "google", audience: "googleapis.com", action: "google:chat:send", fields: ["space"], resource: (t) => `space:${t.space}`, path: (t) => `chat/v1/spaces/${t.space}/messages` },
  github_comment: { vendor: "github", audience: "github.com", action: "github:issues:write", fields: ["repository_id", "issue"], resource: (t) => `repo:${t.repository_id}`, path: (t) => `repositories/${t.repository_id}/issues/${t.issue}/comments` },
  github_issue: { vendor: "github", audience: "github.com", action: "github:issues:write", fields: ["repository_id"], resource: (t) => `repo:${t.repository_id}`, path: (t) => `repositories/${t.repository_id}/issues` },
  github_check_run: { vendor: "github", audience: "github.com", action: "github:checks:write", fields: ["repository_id", "check_name"], resource: (t) => `repo:${t.repository_id}`, path: (t) => `repositories/${t.repository_id}/check-runs` },
  github_dispatch: { vendor: "github", audience: "github.com", action: "github:contents:write", fields: ["repository_id", "event_type"], resource: (t) => `repo:${t.repository_id}`, path: (t) => `repositories/${t.repository_id}/dispatches` },
  outlook: { vendor: "microsoft", audience: "graph.microsoft.com", action: "ms:mail:send", fields: ["to"], resource: () => "mailbox:me", path: () => "me/sendMail" },
  gmail: { vendor: "google", audience: "googleapis.com", action: "google:gmail:send", fields: ["to"], resource: () => "mailbox:me", path: () => "gmail/v1/users/me/messages/send" },
  google_chat_app: { vendor: "google", audience: "devicebasedauth.org", action: "dba:chat:send", fields: ["space"], resource: (t) => String(t.space), path: (t) => `chat-app/spaces/${t.space}/messages`,
    format: "app", url: (t) => `/api/v1/google/chat-app/spaces/${t.space}/messages` },
};

const SPACE_ID = /^[A-Za-z0-9_-]{4,64}$/;

const bad = (message: string) => new ApiError("bad_request", message);

/** Check a setup request; unknown members are refused. */
function validateAsMe(value: unknown, format: "as_me" | "app" = "as_me"): { mode: string; target: Target; name: string; budget_usd_per_month: number; lifetime_days: number } {
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad("expected an object");
  const modes = Object.keys(AS_ME_MODES).filter((k) => (AS_ME_MODES[k]!.format ?? "as_me") === format);
  const mode = AS_ME_MODES[v.mode as string];
  if (!mode || !modes.includes(v.mode as string)) throw bad(`mode must be one of ${modes.join(", ")}`);
  const unknown = Object.keys(v).filter((k) => !["mode", "name", "budget_usd_per_month", "lifetime_days", ...mode.fields].includes(k));
  if (unknown.length) throw bad(`unknown settings for ${v.mode as string}: ${unknown.join(", ")}`);
  const target: Target = {};
  for (const f of mode.fields) {
    const x = v[f];
    if (f === "to") {
      if (!Array.isArray(x) || x.length < 1 || x.length > 10 || !x.every((a) => typeof a === "string" && a.length <= 254 && EMAIL_RE.test(a))) throw bad("to must list 1–10 email addresses, fixed when the endpoint is made");
      target.to = x as string[];
    } else if (f === "repository_id" || f === "issue") {
      if (typeof x !== "string" && typeof x !== "number" || !/^[1-9][0-9]{0,15}$/.test(String(x))) throw bad(`${f} must be a number (the repository's numeric id; the issue or pull request number)`);
      target[f] = String(x);
    } else if (f === "check_name" || f === "event_type") {
      // The check run's name and the dispatch's event type are fixed by the owner, not by messages.
      if (typeof x !== "string" || !/^[A-Za-z0-9._ -]{1,100}$/.test(x) || !x.trim()) throw bad(`${f} must be 1–100 letters, digits, spaces and . _ -`);
      target[f] = x;
    } else if (f === "space" && v.mode === "google_chat_app") {
      // The id after spaces/ (as /subetha subscribe shows it); either form is accepted.
      const id = typeof x === "string" ? x.replace(/^spaces\//, "") : "";
      if (!SPACE_ID.test(id)) throw bad("space must be a Google Chat space id (spaces/AAAA… or AAAA…), bound with /subetha subscribe in that space");
      target.space = id;
    } else if (typeof x !== "string" || !ID.test(x)) throw bad(`${f} must be an id of letters, digits and . _ : @ = -`);
    else target[f] = x;
  }
  if (v.name !== undefined && (typeof v.name !== "string" || v.name.length > 100)) throw bad("name must be a string of up to 100 characters");
  const budget = v.budget_usd_per_month ?? 1;
  if (typeof budget !== "number" || !(budget > 0) || budget > 100 || Number(budget.toFixed(6)) !== budget) throw bad("budget_usd_per_month (devicebasedauth.org fees this endpoint may spend each month) must be more than 0 and at most 100");
  const days = v.lifetime_days ?? 30;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 30) throw bad("lifetime_days must be 1–30 (the credential renews itself before it ends)");
  return { mode: v.mode as string, target, name: (v.name as string | undefined) ?? "", budget_usd_per_month: budget, lifetime_days: days as number };
}

export interface CredRow {
  endpoint_id: string; account_id: string; dba_account: string; state: string; access: string; jkt: string; sealed: string;
  enrollment_id: string | null; approval_url: string | null; enrollment_expires: number | null; cid: string | null; exp: number | null;
  last_error: string | null; created_at: number; updated_at: number;
}

const sealedFor = (id: string) => `endpoint:${id}`;
/** The DBA credential row of an `as_me` endpoint, or of a keyless FCM push credential (push-credentials.ts). */
export const getCred = (env: Env, id: string) => env.DB.prepare("SELECT * FROM endpoint_credentials WHERE endpoint_id = ?").bind(id).first<CredRow>();

export function credView(row: CredRow) {
  return {
    endpoint_id: row.endpoint_id, state: row.state,
    ...(row.state === "pending" ? { approval_url: row.approval_url, approval_expires_at: row.enrollment_expires } : {}),
    ...(row.cid ? { credential: { id: row.cid, expires_at: row.exp ? row.exp * 1000 : null } } : {}),
    ...(row.last_error ? { last_error: row.last_error } : {}), created_at: row.created_at, updated_at: row.updated_at,
  };
}

async function topicsOf(env: Env, endpointId: string): Promise<string[]> {
  const { results } = await endpointQueries.subscriptionTopicsByEndpoint(env.DB).bind(endpointId).all<{ topic: string }>();
  return results.map((r) => r.topic);
}

/** Verify (or stop) the endpoint and re-plan its topics. */
async function setVerified(env: Env, endpointId: string, at: number | null) {
  await endpointQueries.updateVerifiedAt(env.DB).bind(at, endpointId).run();
  for (const t of await topicsOf(env, endpointId)) await syncTopicSubscriptions(env, t);
}

async function activate(env: Env, row: CredRow, credential: string, payload: CredentialPayload) {
  const secret = await unseal(env, sealedFor(row.endpoint_id), row.sealed);
  const sealed = await seal(env, sealedFor(row.endpoint_id), { private_jwk: secret.private_jwk, credential });
  await env.DB.prepare("UPDATE endpoint_credentials SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, cid = ?, exp = ?, last_error = NULL, updated_at = ? WHERE endpoint_id = ?")
    .bind(sealed, payload.cid, payload.exp, Date.now(), row.endpoint_id).run();
}

/** Forget an endpoint's credential and revoke it at devicebasedauth.org (best effort). */
export async function dropEndpointCredential(env: Env, endpointId: string): Promise<void> {
  const row = await getCred(env, endpointId);
  if (!row) return;
  await env.DB.prepare("DELETE FROM endpoint_credentials WHERE endpoint_id = ?").bind(endpointId).run();
  if (row.cid) await unseal(env, sealedFor(endpointId), row.sealed).then((s) => revokeCredential(env, s)).catch(() => false);
}

/** Every `as_me` credential of an account (its resources are deleted after the rent grace period). */
export async function dropAccountCredentials(env: Env, accountId: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT endpoint_id FROM endpoint_credentials WHERE account_id = ?").bind(accountId).all<{ endpoint_id: string }>();
  for (const r of results) await dropEndpointCredential(env, r.endpoint_id);
}

/** A new pending credential row: its key, the enrollment poll URL and the approval link, sealed. */
export async function pendingCredential(env: Env, id: string, accountId: string, dbaAccount: string, access: Access, deviceName: string) {
  const { jkt, secret } = await newIdentity();
  const enrollment = await startEnrollment(env, await enrollmentRequest(secret, access, dbaAccount, id, deviceName));
  const now = Date.now();
  return env.DB.prepare(`INSERT INTO endpoint_credentials (endpoint_id, account_id, dba_account, state, access, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, accountId, dbaAccount, JSON.stringify(access), jkt, await seal(env, sealedFor(id), { ...secret, poll_url: enrollment.poll_url }), enrollment.id, enrollment.approval_url, enrollment.expires_at, now, now);
}

/**
 * Poll a pending credential's enrollment once: approved → checked against the access asked for
 * and activated (its payload returned); refused or expired → that state; still waiting → null.
 */
export async function completeEnrollment(env: Env, row: CredRow): Promise<CredentialPayload | null> {
  const secret = await unseal(env, sealedFor(row.endpoint_id), row.sealed);
  const polled = await pollEnrollment(env, secret.poll_url!);
  if (polled.status === "pending") return null;
  if (polled.status !== "approved") {
    await env.DB.prepare("UPDATE endpoint_credentials SET state = ?, updated_at = ? WHERE endpoint_id = ?").bind(polled.status, Date.now(), row.endpoint_id).run();
    return null;
  }
  const payload = await verifyCredential(env, polled.credential!, { jkt: row.jkt, dbaAccount: row.dba_account, access: JSON.parse(row.access) as Access });
  await activate(env, row, polled.credential!, payload);
  return payload;
}

/** Sign one request to devicebasedauth.org with an active row's credential. */
export async function credentialFetch(env: Env, row: CredRow, method: string, url: string, body?: string, timeoutMs = 15_000) {
  return signedFetch(env, await unseal(env, sealedFor(row.endpoint_id), row.sealed), method, url, body, timeoutMs);
}

export function registerAsMeRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const create = (format: "as_me" | "app") => async (c: Context<Vars>) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    requireTransformKeys(c.env);
    const v = validateAsMe(await c.req.json().catch(() => null), format);
    const mode = AS_ME_MODES[v.mode]!;
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    if (!link) throw new ApiError("forbidden", `link this account to devicebasedauth.org first (POST /v1/dba/link): ${format} endpoints post with your own devicebasedauth.org account`);
    const now = Date.now();
    const id = `ep_${ulid()}`;
    const cost = await chargeSetup(c.env, p, accountId, ledgerRef("asms", id));
    const access: Access = { audience: mode.audience, action: mode.action, resource: mode.resource(v.target), budget_usd_per_month: v.budget_usd_per_month, lifetime_seconds: v.lifetime_days * 86400 };
    const { jkt, secret } = await newIdentity();
    const enrollment = await startEnrollment(c.env, await enrollmentRequest(secret, access, link.dba_account, id, `subetha.us endpoint ${v.name || id} (${v.mode})`));
    const address = mode.url ? `${dbaIssuer(c.env)}${mode.url(v.target)}` : `${dbaIssuer(c.env)}/api/v1/${mode.vendor}/proxy/${mode.path(v.target)}`;
    const config = { name: v.name, format, mode: v.mode, target: v.target };
    await c.env.DB.batch([
      endpointQueries.insertWebhook(c.env.DB).bind(id, accountId, address, JSON.stringify(config), now),
      c.env.DB.prepare(`INSERT INTO endpoint_credentials (endpoint_id, account_id, dba_account, state, access, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at)
        VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, accountId, link.dba_account, JSON.stringify(access), jkt, await seal(c.env, sealedFor(id), { ...secret, poll_url: enrollment.poll_url }), enrollment.id, enrollment.approval_url, enrollment.expires_at, now, now),
    ]);
    await audit(c.env, accountId, actorOf(p), "endpoint.create", { id, kind: "webhook", format, mode: v.mode });
    return c.json({ id, kind: "webhook", format, mode: v.mode, target: v.target, ...(v.name ? { name: v.name } : {}), verified: false, ...credView((await getCred(c.env, id))!), cost_microdollars: cost,
      next: `Approve on devicebasedauth.org (approval_url), then POST /v1/endpoints/${id}/as-me/finish` }, 202);
  };
  app.post("/v1/endpoints/as-me", create("as_me"));
  app.post("/v1/endpoints/app", create("app"));

  app.post("/v1/endpoints/:id/as-me/finish", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await getCred(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such as_me endpoint");
    if (row.state !== "pending") return c.json({ ...credView(row), cost_microdollars: 0 });
    const cost = await chargeSetup(c.env, p, accountId, ledgerRef("asmf", row.endpoint_id, Date.now()));
    const payload = await completeEnrollment(c.env, row);
    if (!payload) return c.json({ ...credView((await getCred(c.env, row.endpoint_id))!), cost_microdollars: cost });
    await setVerified(c.env, row.endpoint_id, Date.now());
    await audit(c.env, accountId, actorOf(p), "endpoint.verify", { id: row.endpoint_id, format: "as_me", credential: payload.cid });
    return c.json({ ...credView((await getCred(c.env, row.endpoint_id))!), verified: true, cost_microdollars: cost });
  });

  app.get("/v1/endpoints/:id/as-me", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const row = await getCred(c.env, c.req.param("id"));
    if (!row || row.account_id !== accountId) throw new ApiError("not_found", "no such as_me endpoint");
    return c.json(credView(row));
  });
}

const htmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const b64url = (s: string) => { let bin = ""; for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b); return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const CHECK_CONCLUSIONS = ["success", "failure", "neutral", "cancelled", "skipped", "timed_out", "action_required"];
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 200);

/**
 * The vendor request body for one message. Message text is data: mentions, markup and header
 * breaks it carries are neutralised; recipients and targets come only from the owner's setup.
 */
export function asMeBody(mode: string, target: Target, topic: string, m: Envelope): unknown {
  const click = typeof m.click === "string" && /^https:\/\/[^\s<>"]+$/.test(m.click) ? m.click : null;
  const text = renderText({ message: m.message, enc: m.enc }, 3500);
  const subject = oneLine(m.title || `subetha.us ${topic}`);
  if (mode === "google_chat" || mode === "google_chat_app") return chatPayload("google_chat", topic, m);
  if (mode === "teams") {
    const content = `${m.title ? `<b>${htmlEscape(oneLine(m.title))}</b><br>` : ""}${htmlEscape(text).replace(/\n/g, "<br>")}<br><i>${htmlEscape(topic)}</i>${click ? `<br><a href="${htmlEscape(click)}">Open</a>` : ""}`;
    return { body: { contentType: "html", content } };
  }
  // `@name` would notify someone the owner did not choose; a zero-width joiner breaks the mention.
  const md = (s: string) => neutral(s).replace(/@/g, "@\u200d");
  const ghBody = `${md(text)}\n\n_${md(topic)}_${click ? `\n${click}` : ""}`;
  if (mode === "github_comment") return { body: `${m.title ? `**${md(oneLine(m.title))}**\n\n` : ""}${ghBody}` };
  if (mode === "github_issue") return { title: oneLine(m.title || `subetha.us ${topic}`).replace(/@/g, "@\u200d"), body: ghBody };
  if (mode === "github_check_run") {
    // The commit comes from the message (a `github` extension field), the name from the owner's setup.
    const gh = (m.github && typeof m.github === "object" ? m.github : {}) as Record<string, unknown>;
    const sha = typeof gh.head_sha === "string" && /^[0-9a-f]{40}$/.test(gh.head_sha) ? gh.head_sha : null;
    if (!sha) throw new PermanentError("a github_check_run message needs github.head_sha, a 40-character commit id");
    const conclusion = typeof gh.conclusion === "string" && CHECK_CONCLUSIONS.includes(gh.conclusion) ? gh.conclusion : "neutral";
    return { name: target.check_name, head_sha: sha, status: "completed", conclusion, ...(click ? { details_url: click } : {}),
      output: { title: oneLine(m.title || topic), summary: `${md(text)}\n\n_${md(topic)}_`.slice(0, 60_000) } };
  }
  if (mode === "github_dispatch") {
    // Data for a workflow, never rendered by GitHub: the message as it is, under 10 top-level keys.
    return { event_type: target.event_type, client_payload: { topic, id: m.id ?? null, title: m.title ?? null, message: text, click, priority: m.priority ?? 3, tags: Array.isArray(m.tags) ? m.tags.slice(0, 20) : [] } };
  }
  const plain = `${text}\n\n— ${topic}${click ? `\n${click}` : ""}`;
  const to = target.to as string[];
  if (mode === "outlook") return { message: { subject, body: { contentType: "Text", content: plain }, toRecipients: to.map((address) => ({ emailAddress: { address } })) }, saveToSentItems: true };
  const raw = [`To: ${to.join(", ")}`, `Subject: =?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(subject)))}?=`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", btoa(String.fromCharCode(...new TextEncoder().encode(plain)))].join("\r\n");
  return { raw: b64url(raw) };
}

/**
 * Deliver one job to an `as_me` endpoint: the `as_me_send` surcharge (once per delivery), then one
 * signed request through DBA's proxy. Refusals (no approval, scope, installation) are permanent;
 * rate limits and outages are retried.
 */
export async function sendAsMe(job: DeliveryJob, env: Env, ep: EndpointRow & { cfg: Record<string, unknown> }): Promise<{ detail: unknown }> {
  const row = await getCred(env, ep.id);
  if (!row || row.state !== "active") throw new PermanentError(`endpoint ${ep.id} has no approved devicebasedauth.org credential`);
  // Built first: a message the mode cannot use (a check run without its commit) costs no surcharge.
  const body = JSON.stringify(asMeBody(String(ep.cfg.mode), ep.cfg.target as Target, job.topic, job.message));
  const price = actionPriceMicros(PRICES, "as_me_send", await accountTier(env, row.account_id));
  const paid = await accountStub(env, row.account_id).charge(price, ledgerRef("asme", job.reservation.ref), null, {}, true, "sku=as_me_send", true);
  if (!paid.ok) throw new PermanentError("the balance cannot cover the as_me delivery");
  const secret = await unseal(env, sealedFor(ep.id), row.sealed);
  let response: Response;
  try { ({ response } = await signedFetch(env, secret, "POST", ep.address, body, 15_000)); } catch (e) { throw new Error((e as Error).message); }
  const text = await response.text().catch(() => "");
  if (!response.ok) {
    let code = "";
    try { code = String((JSON.parse(text) as { code?: unknown }).code ?? ""); } catch { /* vendor text */ }
    throw httpFailure(response.status, code ? `${code}: ${text}` : text);
  }
  return { detail: { status: response.status, dba_cost_microdollars: Number(response.headers.get("dba-cost-microdollars") ?? 0) || 0, surcharge_microdollars: price } };
}

/** Daily: renew credentials ending within a week (each charged transform_setup); stop those refused. */
export async function renewEndpointCredentials(env: Env, now = Date.now(), limit = 50): Promise<{ renewed: number; stopped: number }> {
  const { results } = await env.DB.prepare("SELECT * FROM endpoint_credentials WHERE state = 'active' AND exp < ? ORDER BY exp LIMIT ?").bind(Math.floor(now / 1000) + RENEW_WITHIN_S, limit).all<CredRow>();
  let renewed = 0; let stopped = 0;
  const note = (row: CredRow, error: string) => env.DB.prepare("UPDATE endpoint_credentials SET last_error = ?, updated_at = ? WHERE endpoint_id = ?").bind(error, now, row.endpoint_id).run();
  const stop = async (row: CredRow, state: string, error: string) => {
    await env.DB.prepare("UPDATE endpoint_credentials SET state = ?, last_error = ?, updated_at = ? WHERE endpoint_id = ?").bind(state, error, now, row.endpoint_id).run();
    await setVerified(env, row.endpoint_id, null);
    stopped++;
  };
  for (const row of results) {
    if (row.exp !== null && row.exp * 1000 <= now) { await stop(row, "expired", "the credential ended before it could be renewed"); continue; }
    const price = actionPriceMicros(PRICES, "transform_setup", await accountTier(env, row.account_id));
    const paid = await accountStub(env, row.account_id).charge(price, ledgerRef("asmr", row.endpoint_id, row.exp), null, {}, true);
    if (!paid.ok) { await note(row, "renewal waits for funds"); continue; }
    const secret = await unseal(env, sealedFor(row.endpoint_id), row.sealed);
    const result = await renewCredential(env, secret, row.cid!);
    if (result.status === "refused") { await stop(row, "needs_approval", "devicebasedauth.org refused the renewal; set the endpoint up again"); continue; }
    if (result.status !== "renewed") { await note(row, "renewal failed; retrying tomorrow"); continue; }
    try {
      const payload = await verifyCredential(env, result.credential, { jkt: row.jkt, dbaAccount: row.dba_account, access: JSON.parse(row.access) as Access }, { cid: row.cid!, exp: row.exp! });
      await activate(env, row, result.credential, payload);
      renewed++;
    } catch {
      await stop(row, "needs_approval", "the renewed credential did not match this endpoint; set it up again");
    }
  }
  return { renewed, stopped };
}

/** Queries on endpoint_credentials used outside this module. */
export const endpointCredentialQueries = {
  activeIdsForDbaAccount: (db: D1Database) => db.prepare("SELECT endpoint_id FROM endpoint_credentials WHERE account_id = ? AND dba_account = ? AND state = 'active'"),
  revokeForUnlinkedDba: (db: D1Database) => db.prepare("UPDATE endpoint_credentials SET state = 'revoked', last_error = 'devicebasedauth.org account unlinked', updated_at = ? WHERE endpoint_id = ? AND dba_account = ?"),
  exportForAccount: (db: D1Database) => db.prepare("SELECT endpoint_id, dba_account, state, access, jkt, cid, exp, last_error, created_at, updated_at FROM endpoint_credentials WHERE account_id = ? ORDER BY endpoint_id"),
};
