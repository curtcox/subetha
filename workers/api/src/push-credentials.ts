// Per-account BYO push credentials for APNs and FCM (PLAN §6).
// Private keys are validated with WebCrypto on upload, stored write-only in D1, and never
// returned by GET. Precedence during delivery: endpoint's credential_id → account default for
// that kind → operator's global environment credentials.
//
// Keyless FCM (devicebasedauth.org B16 GO11, its google_integration §15.4): an `fcm` credential
// may name a DBA provider link of kind `fcm` (`dba_link`) instead of holding a service-account
// key. subetha then holds its own DBA credential for `dba:links:token` on that one link, with a
// monthly limit the owner approves on devicebasedauth.org, and asks DBA for a short-lived FCM
// token per send batch (delivery/fcm.ts). Its sealed key and credential live in
// endpoint_credentials under the push credential's id, so the daily renewal covers it. Uploaded
// service-account keys stay supported and are marked legacy.
import { ulid } from "@subetha/sdk/protocol";
import { dbaLinkQueries } from "./dba-links.ts";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { pemToDer } from "./delivery/push.ts";
import { PermanentError } from "./delivery/senders.ts";
import { ApiError } from "./errors.ts";
import { completeEnrollment, credView, dropEndpointCredential, getCred, pendingCredential } from "./as-me.ts";
import { requireTransformKeys, type Access } from "./transform-keys.ts";
import { chargeSetup } from "./transforms.ts";
import type { Env } from "./types.ts";


export type PushCredentialKind = "apns" | "fcm";

export interface ApnsCredentialConfig {
  key_p8: string;
  key_id: string;
  team_id: string;
  topic: string;
  sandbox?: boolean;
}

export interface FcmCredentialConfig {
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
}

/** An FCM credential through a devicebasedauth.org link: no key here. */
export interface FcmLinkConfig {
  project_id: string;
  dba_link: string;
}
import { ledgerRef } from "./ledger-refs.ts";
import type { App, PrincipalFn } from "./http.ts";

const LINK_ID = /^lnk_[0-9A-Z]{16}$/;

/** The DBA access a keyless FCM credential asks for: one link's tokens, within a monthly limit. */
function linkAccess(link: string, budget: number, days: number): Access {
  return { audience: "devicebasedauth.org", action: "dba:links:token", resource: link, budget_usd_per_month: budget, lifetime_seconds: days * 86400 };
}

function validateFcmLink(body: Record<string, unknown>): { config: FcmLinkConfig; budget: number; days: number } {
  const unknown = Object.keys(body).filter((k) => !["kind", "name", "is_default", "dba_link", "project_id", "budget_usd_per_month", "lifetime_days"].includes(k));
  if (unknown.length) throw new ApiError("bad_request", `unknown settings for a keyless FCM credential: ${unknown.join(", ")}`);
  if (typeof body.dba_link !== "string" || !LINK_ID.test(body.dba_link)) throw new ApiError("bad_request", "dba_link must be a devicebasedauth.org link id (lnk_…) of kind fcm");
  const project_id = typeof body.project_id === "string" ? body.project_id.trim() : "";
  if (!/^[a-z0-9][a-z0-9-]{3,63}$/i.test(project_id)) throw new ApiError("bad_request", "project_id must be the Firebase project id the link's project sends for");
  const budget = body.budget_usd_per_month ?? 1;
  if (typeof budget !== "number" || !(budget > 0) || budget > 100 || Number(budget.toFixed(6)) !== budget) throw new ApiError("bad_request", "budget_usd_per_month (devicebasedauth.org link fees these pushes may spend each month) must be more than 0 and at most 100");
  const days = body.lifetime_days ?? 30;
  if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 30) throw new ApiError("bad_request", "lifetime_days must be 1–30 (the credential renews itself before it ends)");
  return { config: { project_id, dba_link: body.dba_link }, budget, days: days as number };
}

interface PushCredentialRow {
  id: string;
  account_id: string;
  kind: PushCredentialKind;
  name: string;
  config: string;
  is_default: number;
  created_at: number;
}

async function publicCredential(env: Env, row: PushCredentialRow) {
  const cfg = JSON.parse(row.config) as Record<string, unknown>;
  const linked = row.kind === "fcm" && typeof cfg.dba_link === "string";
  const cred = linked ? await getCred(env, row.id) : null;
  const summary = row.kind === "apns"
    ? { key_id: cfg.key_id, team_id: cfg.team_id, topic: cfg.topic, sandbox: !!cfg.sandbox }
    : linked
      ? { project_id: cfg.project_id, source: "dba_link", dba_link: cfg.dba_link, ...(cred ? { dba: (({ endpoint_id: _, ...rest }) => rest)(credView(cred)) } : {}) }
      : { project_id: cfg.project_id, client_email: cfg.client_email, source: "service_account", legacy: true };
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    is_default: !!row.is_default,
    created_at: row.created_at,
    ...summary,
  };
}

async function validateApnsConfig(body: Record<string, unknown>): Promise<ApnsCredentialConfig> {
  const key_p8 = typeof body.key_p8 === "string" ? body.key_p8.trim() : "";
  const key_id = typeof body.key_id === "string" ? body.key_id.trim() : "";
  const team_id = typeof body.team_id === "string" ? body.team_id.trim() : "";
  const topic = typeof body.topic === "string" ? body.topic.trim() : "";
  const sandbox = body.sandbox === undefined ? false : Boolean(body.sandbox);
  if (!/^[A-Z0-9]{10}$/i.test(key_id)) throw new ApiError("bad_request", "key_id must be a 10-character Apple Key ID");
  if (!/^[A-Z0-9]{10}$/i.test(team_id)) throw new ApiError("bad_request", "team_id must be a 10-character Apple Team ID");
  if (!topic || topic.length > 200 || /\s/.test(topic)) throw new ApiError("bad_request", "topic (bundle ID) is required");
  if (!key_p8) throw new ApiError("bad_request", "key_p8 (PEM private key) is required");
  try {
    await crypto.subtle.importKey("pkcs8", pemToDer(key_p8) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  } catch {
    throw new ApiError("bad_request", "key_p8 must be a valid PKCS#8 P-256 PEM private key");
  }
  return { key_p8, key_id, team_id, topic, sandbox };
}

async function validateFcmConfig(body: Record<string, unknown>): Promise<FcmCredentialConfig> {
  let raw: Record<string, unknown> = body;
  if (body.service_account !== undefined) {
    if (typeof body.service_account === "string") {
      try {
        raw = JSON.parse(body.service_account) as Record<string, unknown>;
      } catch {
        throw new ApiError("bad_request", "service_account must be valid JSON");
      }
    } else if (typeof body.service_account === "object" && body.service_account !== null && !Array.isArray(body.service_account)) {
      raw = body.service_account as Record<string, unknown>;
    } else {
      throw new ApiError("bad_request", "service_account must be a JSON string or object");
    }
  }
  const project_id = typeof raw.project_id === "string" ? raw.project_id.trim() : "";
  const client_email = typeof raw.client_email === "string" ? raw.client_email.trim() : "";
  const private_key = typeof raw.private_key === "string" ? raw.private_key.trim() : "";
  const private_key_id = typeof raw.private_key_id === "string" && raw.private_key_id.trim() ? raw.private_key_id.trim().slice(0, 128) : undefined;
  if (!/^[a-z0-9][a-z0-9-]{3,63}$/i.test(project_id)) throw new ApiError("bad_request", "invalid Firebase project_id");
  if (!client_email || client_email.length > 200 || !client_email.includes("@")) throw new ApiError("bad_request", "invalid Firebase client_email");
  if (!private_key) throw new ApiError("bad_request", "private_key (PEM) is required");
  if (raw.token_uri !== undefined && raw.token_uri !== "https://oauth2.googleapis.com/token") {
    throw new ApiError("bad_request", "custom token_uri is not supported; use standard Google service accounts");
  }
  try {
    await crypto.subtle.importKey("pkcs8", pemToDer(private_key) as BufferSource, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  } catch {
    throw new ApiError("bad_request", "private_key must be a valid PKCS#8 RSA PEM private key");
  }
  return { project_id, client_email, private_key, ...(private_key_id ? { private_key_id } : {}) };
}

/**
 * Resolves the BYO push credential for an endpoint delivery.
 * - If `credentialId` is specified on the endpoint, it must still exist (otherwise PermanentError).
 * - Otherwise returns the account's default credential for `kind`, or null to fall back to operator env.
 */
export async function resolvePushCredential<T>(
  env: Env,
  accountId: string,
  kind: PushCredentialKind,
  credentialId?: string,
): Promise<{ id: string; config: T } | null> {
  if (credentialId) {
    const row = await env.DB.prepare("SELECT id, config FROM push_credentials WHERE id = ? AND account_id = ? AND kind = ?")
      .bind(credentialId, accountId, kind).first<{ id: string; config: string }>();
    if (!row) throw new PermanentError(`push credential ${credentialId} no longer exists`);
    return { id: row.id, config: JSON.parse(row.config) as T };
  }
  const def = await env.DB.prepare("SELECT id, config FROM push_credentials WHERE account_id = ? AND kind = ? AND is_default = 1 LIMIT 1")
    .bind(accountId, kind).first<{ id: string; config: string }>();
  return def ? { id: def.id, config: JSON.parse(def.config) as T } : null;
}

export function registerPushCredentialRoutes(app: App, principal: PrincipalFn) {
  app.get("/v1/push/credentials", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare(
      "SELECT id, account_id, kind, name, config, is_default, created_at FROM push_credentials WHERE account_id = ? ORDER BY created_at DESC",
    ).bind(accountId).all<PushCredentialRow>();
    return c.json({ credentials: await Promise.all(results.map((r) => publicCredential(c.env, r))) });
  });

  app.post("/v1/push/credentials", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const body = (await c.req.json()) as Record<string, unknown>;
    const kind = body.kind;
    if (kind !== "apns" && kind !== "fcm") throw new ApiError("bad_request", "kind must be apns or fcm");
    const name = body.name === undefined ? "" : typeof body.name === "string" && body.name.length <= 100 ? body.name : (() => { throw new ApiError("bad_request", "name must be a string of up to 100 characters"); })();
    const keyless = kind === "fcm" && body.dba_link !== undefined;
    const linked = keyless ? validateFcmLink(body) : null;
    let dbaAccount = "";
    if (linked) {
      requireTransformKeys(c.env);
      const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
      if (!link) throw new ApiError("forbidden", "link this account to devicebasedauth.org first (POST /v1/dba/link): keyless FCM uses a provider link of your own devicebasedauth.org account");
      dbaAccount = link.dba_account;
    }
    const config = linked ? linked.config : kind === "apns" ? await validateApnsConfig(body) : await validateFcmConfig(body);
    const existing = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM push_credentials WHERE account_id = ? AND kind = ?")
      .bind(accountId, kind).first<{ n: number }>();
    const isDefault = body.is_default === undefined ? (existing?.n ?? 0) === 0 : Boolean(body.is_default);
    const id = `pcred_${ulid()}`;
    const now = Date.now();
    const cost = linked ? await chargeSetup(c.env, p, accountId, ledgerRef("pcrs", id)) : 0;
    const row: PushCredentialRow = { id, account_id: accountId, kind, name, config: JSON.stringify(config), is_default: isDefault ? 1 : 0, created_at: now };
    const stmts: D1PreparedStatement[] = [];
    if (isDefault) {
      stmts.push(c.env.DB.prepare("UPDATE push_credentials SET is_default = 0 WHERE account_id = ? AND kind = ?").bind(accountId, kind));
    }
    stmts.push(
      c.env.DB.prepare("INSERT INTO push_credentials (id, account_id, kind, name, config, is_default, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(row.id, row.account_id, row.kind, row.name, row.config, row.is_default, row.created_at),
    );
    if (linked) stmts.push(await pendingCredential(c.env, id, accountId, dbaAccount, linkAccess(linked.config.dba_link, linked.budget, linked.days), `subetha.us FCM pushes ${name || id}`));
    await c.env.DB.batch(stmts);
    await audit(c.env, accountId, actorOf(p), "push_credential.create", { id, kind, name, is_default: isDefault, ...(linked ? { dba_link: linked.config.dba_link } : {}) });
    const view = await publicCredential(c.env, row);
    if (!linked) return c.json(view, 201);
    return c.json({ ...view, cost_microdollars: cost, next: `Approve on devicebasedauth.org (dba.approval_url), then POST /v1/push/credentials/${id}/finish` }, 202);
  });

  app.post("/v1/push/credentials/:id/finish", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id, account_id, kind, name, config, is_default, created_at FROM push_credentials WHERE id = ? AND account_id = ?")
      .bind(id, accountId).first<PushCredentialRow>();
    const cred = existing ? await getCred(c.env, id) : null;
    if (!existing || !cred) throw new ApiError("not_found", "no such keyless FCM credential");
    if (cred.state !== "pending") return c.json({ ...(await publicCredential(c.env, existing)), cost_microdollars: 0 });
    const cost = await chargeSetup(c.env, p, accountId, ledgerRef("pcrf", id, Date.now()));
    const payload = await completeEnrollment(c.env, cred);
    if (payload) await audit(c.env, accountId, actorOf(p), "push_credential.verify", { id, credential: payload.cid });
    return c.json({ ...(await publicCredential(c.env, existing)), cost_microdollars: cost });
  });

  app.patch("/v1/push/credentials/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const id = c.req.param("id");
    const existing = await c.env.DB.prepare("SELECT id, account_id, kind, name, config, is_default, created_at FROM push_credentials WHERE id = ? AND account_id = ?")
      .bind(id, accountId).first<PushCredentialRow>();
    if (!existing) throw new ApiError("not_found");
    const body = (await c.req.json()) as { name?: unknown; is_default?: unknown };
    const stmts: D1PreparedStatement[] = [];
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.length > 100) throw new ApiError("bad_request", "name must be a string of up to 100 characters");
      existing.name = body.name;
      stmts.push(c.env.DB.prepare("UPDATE push_credentials SET name = ? WHERE id = ?").bind(body.name, id));
    }
    if (body.is_default !== undefined) {
      if (typeof body.is_default !== "boolean") throw new ApiError("bad_request", "is_default must be a boolean");
      if (body.is_default) {
        stmts.push(c.env.DB.prepare("UPDATE push_credentials SET is_default = 0 WHERE account_id = ? AND kind = ?").bind(accountId, existing.kind));
      }
      existing.is_default = body.is_default ? 1 : 0;
      stmts.push(c.env.DB.prepare("UPDATE push_credentials SET is_default = ? WHERE id = ?").bind(existing.is_default, id));
    }
    if (stmts.length) await c.env.DB.batch(stmts);
    await audit(c.env, accountId, actorOf(p), "push_credential.update", { id, name: body.name, is_default: body.is_default });
    return c.json(await publicCredential(c.env, existing));
  });

  app.delete("/v1/push/credentials/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const id = c.req.param("id");
    const r = await c.env.DB.prepare("DELETE FROM push_credentials WHERE id = ? AND account_id = ?").bind(id, accountId).run();
    if (!r.meta.changes) throw new ApiError("not_found");
    await dropEndpointCredential(c.env, id);
    await audit(c.env, accountId, actorOf(p), "push_credential.delete", { id });
    return c.json({ deleted: true });
  });
}

/** Queries on push_credentials used outside this module. */
export const pushCredentialQueries = {
  deleteForAccount: (db: D1Database) => db.prepare("DELETE FROM push_credentials WHERE account_id = ?"),
  ownedIdOfKind: (db: D1Database) => db.prepare("SELECT id FROM push_credentials WHERE id = ? AND account_id = ? AND kind = ?"),
  exportForAccount: (db: D1Database) => db.prepare("SELECT id, kind, name, is_default, created_at FROM push_credentials WHERE account_id = ? ORDER BY created_at DESC"),
};
