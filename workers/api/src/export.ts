// Self-serve whole-account data export (GET /v1/export; PRINCIPLES.md §3.1.1, §10.4).
// Always free (no metering), admin-only, and redacts all write-only secrets and password/token hashes.
import { signinQueries, type SigninRow } from "./account-signins.ts";
import { topicNameQueries } from "./names.ts";
import { personalFeedQueries } from "./chat/personal-feeds.ts";
import { paymentQueries } from "./payments.ts";
import { ingestSourceQueries } from "./ingest.ts";
import { topicKeyQueries } from "./keys.ts";
import { pushCredentialQueries } from "./push-credentials.ts";
import { endpointCredentialQueries } from "./as-me.ts";
import { commandGrantQueries } from "./chat/command-grants.ts";
import { voiceCredentialQueries } from "./guarded-voice-creds.ts";
import { chatMemberQueries, chatWorkspaceQueries } from "./chat-directory-queries.ts";
import { fileQueries } from "./file-queries.ts";
import { transformQueries } from "./transform-queries.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { deviceQueries } from "./device-queries.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import { tokenQueries } from "./token-queries.ts";
import type { Context, Hono } from "hono";
import type { Envelope } from "@subetha/sdk/protocol";
import { audit, auditQueries, getAccount, heldHandles } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import type { Principal } from "./types.ts";
import type { Vars } from "./http.ts";


/** The newest reports in one export; GET /v1/reports pages through all of them. */
const MAX_EXPORTED_REPORTS = 200;
const SECRET_KEYS = /secret|token|password|private|key|auth/i;

const withAccess = (r: Record<string, unknown>) => ({ ...r, access: parseJson(r.access as string, {}) });

function parseJson(s: string | null | undefined, fallback: unknown = null): unknown {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return s; }
}

/** Strips write-only secrets from freeform JSON configs (e.g. webhook signing secrets). */
function redactSecrets(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactSecrets);
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEYS.test(k)) continue;
      out[k] = redactSecrets(val);
    }
    return out;
  }
  return v;
}

export function registerExportRoutes(app: Hono<Vars>, principal: (c: Context<Vars>) => Promise<Principal>) {
  app.get("/v1/export", async (c) => {
    const p = await principal(c);
    const own = requireAdmin(p), id = c.req.query("account") ?? own;
    // An account that was brought into this one is closed: this is how its history can still be had.
    if (id !== own && (await getAccount(c.env, id))?.merged_into !== own) throw new ApiError("not_found", "no account with that id is part of this one");
    const acct = await getAccount(c.env, id);
    if (!acct) throw new ApiError("not_found");

    const base = c.env.BASE_URL.replace(/\/+$/, "");
    const db = c.env.DB;

    const [
      dbaLink, topics, devices, endpoints, subscriptions, tokens,
      topicKeys, topicTransforms, ingestSources, pushCredentials, endpointCredentials, commandGrants, voiceCredentials,
      files, stripePayments, chatWorkspaces, chatMemberships, personalFeeds, topicNames, auditRows,
      balance, ledgerEntries,
    ] = await Promise.all([
      dbaLinkQueries.linkByAccountId(db).bind(id).first<{ dba_account: string; linked_at: number }>(),
      topicQueries.exportForOwner(db).bind(id).all<{ name: string; policy: string; created_at: number }>(),
      deviceQueries.exportForAccount(db).bind(id).all(),
      endpointQueries.exportEndpoints(db).bind(id).all<{ id: string; kind: string; address: string; config: string; verified_at: number | null; created_at: number }>(),
      endpointQueries.exportSubscriptions(db).bind(id).all(),
      tokenQueries.listForAccount(db).bind(id).all(),
      topicKeyQueries.exportForAccount(db).bind(id).all(),
      transformQueries.exportForAccount(db).bind(id).all(),
      ingestSourceQueries.exportForAccount(db).bind(id).all(),
      pushCredentialQueries.exportForAccount(db).bind(id).all(),
      endpointCredentialQueries.exportForAccount(db).bind(id).all(),
      commandGrantQueries.exportForAccount(db).bind(id).all(),
      voiceCredentialQueries.exportForAccount(db).bind(id).all(),
      fileQueries.exportForAccount(db).bind(id).all<{ id: string; topic: string; name: string; type: string; size: number; message_id: string; expires: number; created_at: number }>(),
      paymentQueries.exportForAccount(db).bind(id).all(),
      chatWorkspaceQueries.exportForOwner(db).bind(id).all<{ handle: string; created_at: number }>(),
      chatMemberQueries.exportForAccount(db).bind(id).all(),
      personalFeedQueries.exportForAccount(db).bind(id).all(),
      topicNameQueries.exportForOwner(db).bind(id).all(),
      auditQueries.exportForAccount(db).bind(id).all<{ id: number; actor: string; action: string; detail: string | null; time: number }>(),
      accountStub(c.env, id).balance().catch(() => null),
      accountStub(c.env, id).entries(0, 1000).catch(() => []),
    ]);

    const retainedMessages: Record<string, Envelope[]> = {};
    for (const t of topics.results.slice(0, 100)) {
      const msgs = await topicStub(c.env, t.name).exportMessages(id, 500).catch(() => []);
      if (msgs.length) retainedMessages[t.name] = msgs;
    }

    // Problem reports stay sealed: the owner opens them with the key only they hold.
    const reports: Record<string, unknown[]> = {};
    let room = MAX_EXPORTED_REPORTS;
    for (const t of topics.results) {
      const sealed = room > 0 && (parseJson(t.policy, {}) as { reports?: unknown }).reports ? await topicStub(c.env, t.name).exportReports(id, room).catch(() => []) : [];
      if (sealed.length) reports[t.name] = sealed;
      room -= sealed.length;
    }

    await audit(c.env, id, actorOf(p), "account.export", {});

    const signins = await signinQueries.forAccount(c.env.DB).bind(id).all<SigninRow>();
    const payload = {
      version: 1,
      exported_at: new Date().toISOString(),
      account: {
        id: acct.id,
        handle: acct.handle,
        former_handle: acct.former_handle ?? null,
        merged_into: acct.merged_into ?? null,
        other_handles: heldHandles(acct).filter((h) => h !== acct.handle),
        email: acct.email,
        clerk_id: signins.results[0]?.signin_id ?? null,
        signins: signins.results.map((r) => ({ id: r.signin_id, name: r.name, added_at: r.added_at })),
        topups_12mo_micros: acct.topups_12mo_micros,
        daily_cap_micros: acct.daily_cap_micros,
        monthly_cap_micros: acct.monthly_cap_micros ?? null,
        allow_transports: parseJson(acct.allow_transports, null),
        deny_transports: parseJson(acct.deny_transports, null),
        oauth_daily_cap_micros: acct.oauth_daily_cap_micros ?? null,
        mcp_confirm_above_micros: acct.mcp_confirm_above_micros ?? null,
        telephony_countries: parseJson(acct.telephony_countries, []),
        paused: !!acct.paused,
        created_at: acct.created_at,
      },
      dba_link: dbaLink ?? null,
      balance: balance ? { available_usd_micros: balance.available, reserved_usd_micros: balance.reserved } : null,
      topics: topics.results.map((t) => ({ name: t.name, policy: parseJson(t.policy, {}), created_at: t.created_at })),
      retained_messages: retainedMessages,
      reports,
      devices: devices.results.map((d) => ({ ...d, capabilities: parseJson(d.capabilities as string, []) })),
      endpoints: endpoints.results.map((e) => ({ id: e.id, kind: e.kind, address: e.address, config: redactSecrets(parseJson(e.config, {})), verified_at: e.verified_at, created_at: e.created_at })),
      subscriptions: subscriptions.results.map((s) => ({ ...s, filter: parseJson(s.filter as string, {}), paused: !!s.paused })),
      tokens: tokens.results.map((t) => ({
        ...t,
        scopes: parseJson(t.scopes as string, []),
        transports: parseJson(t.transports as string | null, null),
        deny_transports: parseJson(t.deny_transports as string | null, null),
        origins: parseJson(t.origins as string | null, null),
        ips: parseJson(t.ips as string | null, null),
      })),
      topic_keys: topicKeys.results.map((k) => ({ ...k, wrapped: parseJson(k.wrapped as string, null) })),
      topic_transforms: topicTransforms.results.map((t) => ({ ...t, config: parseJson(t.config as string, {}) })),
      ingest_sources: ingestSources.results,
      push_credentials: pushCredentials.results.map((r) => ({ ...r, is_default: !!r.is_default })),
      endpoint_credentials: endpointCredentials.results.map(withAccess),
      command_credentials: commandGrants.results.map(withAccess),
      guarded_voice_credentials: voiceCredentials.results.map(withAccess),
      files: files.results.map((f) => ({ ...f, url: `${base}/file/${f.id}/${encodeURIComponent(f.name)}` })),
      ledger: ledgerEntries,
      stripe_payments: stripePayments.results,
      chat_workspaces: chatWorkspaces.results.map((w) => ({ ...w, export_url: `${base}/v1/chat/${encodeURIComponent(w.handle)}/export` })),
      chat_memberships: chatMemberships.results,
      personal_feeds: personalFeeds.results,
      topic_names: topicNames.results,
      audit_log: auditRows.results.map((r) => ({ ...r, detail: parseJson(r.detail, null) })),
    };

    const slug = (acct.handle ?? acct.id).replace(/[^A-Za-z0-9_-]/g, "_");
    return new Response(JSON.stringify(payload, null, 2) + "\n", {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-disposition": `attachment; filename="subetha-export-${slug}.json"`,
      },
    });
  });
}
