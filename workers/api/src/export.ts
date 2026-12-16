// Self-serve whole-account data export (GET /v1/export; PRINCIPLES.md §3.1.1, §10.4).
// Always free (no metering), admin-only, and redacts all write-only secrets and password/token hashes.
import type { Context, Hono } from "hono";
import type { Envelope } from "@subetha/sdk/protocol";
import { audit, getAccount } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal } from "./types.ts";

type Vars = { Bindings: Env; Variables: { principal: Principal } };

const SECRET_KEYS = /secret|token|password|private|key|auth/i;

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
    const id = requireAdmin(p);
    const acct = await getAccount(c.env, id);
    if (!acct) throw new ApiError("not_found");

    const base = c.env.BASE_URL.replace(/\/+$/, "");
    const db = c.env.DB;

    const [
      dbaLink, topics, devices, endpoints, subscriptions, tokens,
      topicKeys, topicTransforms, ingestSources, pushCredentials, endpointCredentials,
      files, stripePayments, chatWorkspaces, chatMemberships, personalFeeds, topicNames, auditRows,
      balance, ledgerEntries,
    ] = await Promise.all([
      db.prepare("SELECT dba_account, linked_at FROM dba_links WHERE account_id = ?").bind(id).first<{ dba_account: string; linked_at: number }>(),
      db.prepare("SELECT name, policy, created_at FROM topics WHERE owner_account_id = ? ORDER BY name").bind(id).all<{ name: string; policy: string; created_at: number }>(),
      db.prepare("SELECT id, name, capabilities, dba_device, dba_credential, created_at, last_seen_at, revoked_at FROM devices WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT id, kind, address, config, verified_at, created_at FROM endpoints WHERE account_id = ? ORDER BY created_at DESC").bind(id).all<{ id: string; kind: string; address: string; config: string; verified_at: number | null; created_at: number }>(),
      db.prepare("SELECT s.id, s.topic, s.endpoint_id, s.filter, s.after_s, s.min_priority, s.paused, s.created_at FROM subscriptions s JOIN endpoints e ON e.id = s.endpoint_id WHERE e.account_id = ? ORDER BY s.created_at DESC").bind(id).all(),
      db.prepare("SELECT id, name, scopes, transports, deny_transports, daily_cap_micros, total_cap_micros, origins, ips, expires_at, created_at, revoked_at FROM tokens WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT topic, kid, device_id, wrapped, created_at FROM topic_keys WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT topic, dba_account, state, config, jkt, cid, exp, last_error, created_at, updated_at FROM topic_transforms WHERE account_id = ? ORDER BY topic").bind(id).all(),
      db.prepare("SELECT id, provider, topic, name, created_at, last_delivery_at FROM ingest_sources WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT id, kind, name, is_default, created_at FROM push_credentials WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT endpoint_id, dba_account, state, access, jkt, cid, exp, last_error, created_at, updated_at FROM endpoint_credentials WHERE account_id = ? ORDER BY endpoint_id").bind(id).all(),
      db.prepare("SELECT id, topic, name, type, size, message_id, expires, created_at FROM files WHERE owner_account_id = ? ORDER BY created_at DESC LIMIT 1000").bind(id).all<{ id: string; topic: string; name: string; type: string; size: number; message_id: string; expires: number; created_at: number }>(),
      db.prepare("SELECT payment_intent, amount_micros, refunded_micros, disputed, created_at FROM stripe_payments WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT handle, created_at FROM chat_workspaces WHERE owner_account_id = ? ORDER BY handle").bind(id).all<{ handle: string; created_at: number }>(),
      db.prepare("SELECT workspace, handle, role, joined_at FROM chat_members WHERE account_id = ? ORDER BY workspace").bind(id).all(),
      db.prepare("SELECT id, scope, query, title, created_at, last_read_at, revoked FROM personal_feeds WHERE account_id = ? ORDER BY created_at DESC").bind(id).all(),
      db.prepare("SELECT name, bought_at, paid_micros, ask_micros FROM topic_names WHERE owner_account_id = ? ORDER BY name").bind(id).all(),
      db.prepare("SELECT id, actor, action, detail, time FROM audit_log WHERE account_id = ? ORDER BY id DESC LIMIT 5000").bind(id).all<{ id: number; actor: string; action: string; detail: string | null; time: number }>(),
      accountStub(c.env, id).balance().catch(() => null),
      accountStub(c.env, id).entries(0, 1000).catch(() => []),
    ]);

    const retainedMessages: Record<string, Envelope[]> = {};
    for (const t of topics.results.slice(0, 100)) {
      const msgs = await topicStub(c.env, t.name).exportMessages(id, 500).catch(() => []);
      if (msgs.length) retainedMessages[t.name] = msgs;
    }

    await audit(c.env, id, actorOf(p), "account.export", {});

    const payload = {
      version: 1,
      exported_at: new Date().toISOString(),
      account: {
        id: acct.id,
        handle: acct.handle,
        email: acct.email,
        clerk_id: acct.clerk_id,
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
      endpoint_credentials: endpointCredentials.results.map((r) => ({ ...r, access: parseJson(r.access as string, {}) })),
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
