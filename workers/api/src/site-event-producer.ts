// Site events from subetha (devicebasedauth.org B11 J7, its spec/site-events.md): consent DBA pushes
// by signed webhook, a prepaid event staged on the delivery queue by the operation that caused it,
// and delivery that publishes in-process through a short-lived DBA publish token.
import { revokeDevicesByCredential } from "./devices.ts";
import { dropRevokedMcpSubscriptions } from "./mcp-events.ts";
import type { Hono } from "hono";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountStub } from "./durable/account.ts";
import { connectorEvent } from "./connector.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { endRevokedSignins } from "./dba-signin.ts";
import { dbaEvent, dbaIssuer } from "./dba.ts";
import { signSubethaEvent, siteEventSigningReady } from "./site-events.ts";
import { recordPushedRevocations } from "./transform-keys.ts";
import type { Env } from "./types.ts";
import { ledgerRef } from "./ledger-refs.ts";

const SITE_EVENT_TYPES = new Set(["balance.low", "balance.deposited", "account.frozen", "account.link_removed", "endpoint.failed", "credential.revoked"]);
/** Account events also go to DBA as receipts, so its joined view refreshes its cached summary. */
const ACCOUNT_TYPES = new Set(["balance.low", "balance.deposited", "account.frozen", "account.link_removed", "credential.revoked"]);
/** balance.low fires when spendable credit first falls below $1. */
export const LOW_BALANCE_MICROS = 1_000_000;
export const SITE_EVENT_ATTEMPTS = 2;
const TOPIC = /^(?:@[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[A-Za-z0-9_-]{1,64}|t_[a-z2-7]{26}|(?!t_)[a-z0-9][a-z0-9_-]{1,62}[a-z0-9])$/;

export interface SiteEventJob { kind: "site-event"; account: string; dba_account: string; type: string; jti: string; receipt: boolean; data: Record<string, unknown> }
export const isSiteEventJob = (body: unknown): body is SiteEventJob => (body as { kind?: string })?.kind === "site-event";
export const siteEventPrice = () => actionPriceMicros(PRICES, "site_event" as never);

/** A signed batch of 100 revocations, the most DBA sends at once, is about 25 KB. */
const MAX_EVENT_BYTES = 65_536;

/** Receive devicebasedauth.org webhooks: revocations take effect at once across all verifier caches; consent is stored. */
export function registerSiteEventRoutes(app: Hono<{ Bindings: Env }>) {
  app.post("/v1/dba/events", async (c) => {
    const body = await c.req.text();
    if (body.length > MAX_EVENT_BYTES) return c.json({ error: "event too large", code: "bad_request" }, 413);
    const r = await dbaEvent(c.env, body);
    if (!r.ok) return c.json({ error: r.message, code: r.code }, r.status as 400);
    // Fan out verified revocations to the MCP connector verifier and broker/transform revocation cache (PRINCIPLES.md §10.2).
    if (r.type === "credentials.revoked") {
      await connectorEvent(c.env, body).catch(() => {});
      const creds = (r.payload as { credentials?: ReadonlyArray<{ status?: { uri?: string; idx?: number }; exp?: number }> })?.credentials;
      if (Array.isArray(creds)) {
        recordPushedRevocations(creds);
        await revokeDevicesByCredential(c.env, creds);
        await dropRevokedMcpSubscriptions(c.env, creds).catch(() => 0);
      }
    }
    if (r.type === "sessions.revoked") await endRevokedSignins(c.env, (r.payload as { sessions: { sid: string }[] }).sessions);
    if (r.type === "events.consent") await recordConsent(c.env, r.payload as { account: string; types: string[]; version: number });
    return c.body(null, 204);
  });
}

/** The person's choice of events goes with their DBA account when that moves to another subetha account. */
export const moveConsent = (db: D1Database) => db.prepare("UPDATE OR REPLACE site_event_consent SET account_id = ?3 WHERE dba_account = ?1 AND account_id = ?2");

/** Apply the newest consent for the subetha account linked to that DBA account; others are ignored. */
export async function recordConsent(env: Env, { account, types, version }: { account: string; types: string[]; version: number }) {
  const link = await dbaLinkQueries.accountIdByDbaAccount(env.DB).bind(account).first<{ account_id: string }>();
  if (!link) return false;
  const allowed = JSON.stringify(types.filter((t) => SITE_EVENT_TYPES.has(t)));
  const r = await env.DB.prepare(`INSERT INTO site_event_consent (account_id, dba_account, types, version) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET dba_account = excluded.dba_account, types = excluded.types, version = excluded.version
    WHERE excluded.version > site_event_consent.version OR excluded.dba_account <> site_event_consent.dba_account`).bind(link.account_id, account, allowed, version).run();
  return r.meta.changes > 0;
}

/** Consented types for an account, as DBA last said (for the console and tests). */
export async function consentedTypes(env: Env, accountId: string, dbaAccount?: string): Promise<string[]> {
  const row = await env.DB.prepare("SELECT dba_account, types FROM site_event_consent WHERE account_id = ?").bind(accountId).first<{ dba_account: string; types: string }>();
  if (!row || (dbaAccount && row.dba_account !== dbaAccount)) return [];
  return JSON.parse(row.types) as string[];
}

/**
 * Charge `site_event` (once per event id) and queue one event when the owner consented to its type
 * and the deployment can sign and ask DBA. `dbaAccount` defaults to the current link; unlinking
 * passes the one it removes. `charge` lets the account object charge itself without a round trip.
 * Never throws: a failure here never fails the operation it reports.
 */
export async function stageSiteEvent(env: Env, accountId: string, ev: { type: string; id: string; data: Record<string, unknown>; dbaAccount?: string },
  charge?: (micros: number, ref: string) => Promise<{ ok: boolean; duplicate?: boolean }>): Promise<SiteEventJob | null> {
  try {
    if (!SITE_EVENT_TYPES.has(ev.type) || !env.DBA_EVENTS_KEY || !env.DELIVERY || !siteEventSigningReady(env)) return null;
    const dbaAccount = ev.dbaAccount ?? (await dbaLinkQueries.dbaAccountByAccountId(env.DB).bind(accountId).first<{ dba_account: string }>())?.dba_account;
    if (!dbaAccount || !(await consentedTypes(env, accountId, dbaAccount)).includes(ev.type)) return null;
    const jti = `${ev.type.replace(".", "_")}_${ev.id.replace(/[^A-Za-z0-9]/g, "").slice(0, 100)}`;
    const micros = siteEventPrice();
    // `once`: a repeated cause charges nothing more; controls are bypassed (a frozen or paused account
    // still hears why) but the balance must cover the event.
    const paid = await (charge ? charge(micros, ledgerRef("site-event", jti)) : accountStub(env, accountId).charge(micros, ledgerRef("site-event", jti), null, {}, true, "sku=site_event", true));
    if (!paid.ok || (paid as { duplicate?: boolean }).duplicate) return null;
    const job: SiteEventJob = { kind: "site-event", account: accountId, dba_account: dbaAccount, type: ev.type, jti, receipt: ACCOUNT_TYPES.has(ev.type), data: { ...ev.data, charged_microdollars: micros } };
    await (env.DELIVERY as unknown as Queue<SiteEventJob>).send(job);
    return job;
  } catch (e) {
    console.error("site event staging skipped", (e as Error).message);
    return null;
  }
}

async function dbaPost(env: Env, path: string, body: unknown) {
  return fetch(`${dbaIssuer(env)}${path}`, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(3000),
    headers: { Authorization: `ApiKey ${env.DBA_EVENTS_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/**
 * Queue consumer for one site event. Signs at delivery (a fresh `iat` on the retry), keeps the stable
 * `jti`, publishes through subetha's own publish route with the DBA token, never logs either. A DBA
 * refusal withdraws the stored consent. Returns "done" or "retry".
 */
export async function deliverSiteEvent(job: SiteEventJob, env: Env, publish: (req: Request) => Promise<Response>): Promise<"done" | "retry"> {
  try {
    const response = await dbaPost(env, "/api/v1/joined/event-token", { account: job.dba_account, source: "subetha.us" });
    const grant = await response.json().catch(() => ({})) as { token?: string; topic?: string; types?: string[]; code?: string };
    if (grant.code === "events_paused" || grant.code === "source_not_allowed") {
      await env.DB.prepare("UPDATE site_event_consent SET types = '[]' WHERE account_id = ? AND dba_account = ?").bind(job.account, job.dba_account).run();
      return "done";
    }
    if (!response.ok || typeof grant.token !== "string" || typeof grant.topic !== "string" || !TOPIC.test(grant.topic) || !Array.isArray(grant.types)) return "retry";
    if (!grant.types.includes(job.type)) return "done";
    const event = await signSubethaEvent(env, { acct: job.dba_account, jti: job.jti, type: job.type, data: job.data });
    const published = await publish(new Request(`${env.BASE_URL || "https://subetha.us"}/${grant.topic}`, { method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/jwt", "Idempotency-Key": job.jti }, body: event }));
    await published.body?.cancel();
    // A 4xx (balance, budget, topic) will not improve in a minute; 429 and 5xx may.
    if (!published.ok && (published.status >= 500 || published.status === 429)) return "retry";
    if (published.ok && job.receipt) {
      // Best effort: the receipt only refreshes DBA's 60-second cache sooner.
      try { await (await dbaPost(env, "/api/v1/joined/event-receipt", { event })).body?.cancel(); } catch { /* never retried */ }
    }
    return "done";
  } catch {
    return "retry";
  }
}
