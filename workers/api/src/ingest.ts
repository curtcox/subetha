// Ingest (device-based-auth STATUS B17, todo/vendor_integrations.md VX4(b)): one framework for
// webhooks that vendors send to subetha, with a verifier per provider. A source belongs to an
// account and names one of its topics; each verified delivery is republished there as a small
// "thin" event (type, ids, a few fields), never the vendor's whole payload. Secrets are
// write-only: shown once when subetha makes them, never returned again.
//
//   POST /v1/ingest-sources            { provider, topic, name?, secret? }  (account admin)
//   GET  /v1/ingest-sources            list (no secrets)
//   POST /v1/ingest-sources/:id/secret rotate: a new secret, the previous one kept until the next rotation
//   DELETE /v1/ingest-sources/:id
//   POST /v1/ingest/:provider/:id      the vendor's delivery (public; signature checked)
//
// Each event is tagged `ingest`, the provider and the vendor's own type (`session.status_idle`,
// `push`, `issues.opened`), so a subscription's tag filter can pick, say, only finished Claude
// sessions for a cronly trigger (the agent_session action's result mode).
//
// Providers: `standard` (any Standard Webhooks sender), `anthropic`, `openai` (Standard Webhooks)
// and `github` (X-Hub-Signature-256). Azure Event Grid and Google Pub/Sub push come next.
import type { Context, Hono } from "hono";
import { isTopic, ulid } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { hmacSha256Hex, timingSafeEqual } from "./crypto.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import type { Env, Principal } from "./types.ts";
import { newWebhookSecret, verifyStandardWebhook } from "./vendor/devicebasedauth/standard-webhooks.js";

type Vars = { Bindings: Env; Variables: { principal: Principal } };
type PrincipalFn = (c: Context<Vars>) => Promise<Principal>;

export const INGEST_PROVIDERS = ["standard", "anthropic", "openai", "github"] as const;
type Provider = (typeof INGEST_PROVIDERS)[number];
const MAX_BODY = 256 * 1024;
const MAX_SOURCES = 50;
// The vendor shows its own secret for these, so the account owner pastes it in.
const VENDOR_MADE_SECRET: Provider[] = ["anthropic", "openai"];

interface SourceRow { id: string; account_id: string; provider: Provider; topic: string; name: string; secrets: string; created_at: number; last_delivery_at: number | null }

const publicSource = (s: SourceRow, baseUrl: string) => ({ id: s.id, provider: s.provider, topic: s.topic, name: s.name, url: `${baseUrl}/v1/ingest/${s.provider}/${s.id}`, created_at: s.created_at, last_delivery_at: s.last_delivery_at });

function githubSecret(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Verify one delivery; returns the delivery id (for de-duplication) or null. */
async function verify(provider: Provider, secrets: string[], headers: Headers, body: string): Promise<string | null> {
  if (provider === "github") {
    const sig = headers.get("x-hub-signature-256") ?? "";
    for (const secret of secrets) if (timingSafeEqual(`sha256=${await hmacSha256Hex(secret, body)}`, sig)) return headers.get("x-github-delivery") ?? `gh-${await hmacSha256Hex(secret, sig)}`;
    return null;
  }
  const result = await verifyStandardWebhook(headers, body, secrets.filter((s) => s.startsWith("whsec_")));
  return result.ok ? result.id : null;
}

const str = (v: unknown, n = 120) => (typeof v === "string" ? v.slice(0, n) : typeof v === "number" ? String(v) : undefined);

/** The thin event: what happened and to what, by id; the receiver fetches more if it needs it. */
export function thinEvent(provider: Provider, headers: Headers, payload: Record<string, unknown>): { type: string; fields: Record<string, string> } {
  const fields: Record<string, string> = {};
  const put = (k: string, v: unknown) => { const s = str(v); if (s !== undefined) fields[k] = s; };
  if (provider === "github") {
    const event = headers.get("x-github-event") ?? "unknown";
    const repo = payload.repository as Record<string, unknown> | undefined;
    put("action", payload.action); put("repository_id", repo?.id); put("repository", repo?.full_name);
    put("sender_id", (payload.sender as Record<string, unknown> | undefined)?.id); put("ref", payload.ref);
    put("after", payload.after);
    return { type: `github.${event}${typeof payload.action === "string" ? `.${payload.action}` : ""}`.slice(0, 120), fields };
  }
  const data = payload.data as Record<string, unknown> | undefined;
  put("id", payload.id); put("data_id", data?.id); put("object", payload.object ?? data?.object); put("created_at", payload.created_at ?? payload.timestamp);
  return { type: `${provider}.${str(payload.type, 100) ?? "event"}`, fields };
}

export function registerIngestRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.post("/v1/ingest-sources", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const body = (await c.req.json()) as { provider?: string; topic?: string; name?: unknown; secret?: unknown };
    if (!INGEST_PROVIDERS.includes(body.provider as Provider)) throw new ApiError("bad_request", `provider must be one of ${INGEST_PROVIDERS.join(", ")}`);
    const provider = body.provider as Provider;
    if (typeof body.topic !== "string" || !isTopic(body.topic)) throw new ApiError("invalid_topic");
    const meta = await topicStub(c.env, body.topic).getMeta();
    if (!meta || meta.owner !== accountId) throw new ApiError("forbidden", "topic must be a topic you own");
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 100)) throw new ApiError("bad_request", "name must be a string of up to 100 characters");
    let secret: string;
    let made = false;
    if (body.secret !== undefined) {
      const ok = typeof body.secret === "string" && (provider === "github" ? /^[\x21-\x7e]{16,256}$/.test(body.secret) : /^whsec_[A-Za-z0-9+/=]{32,100}$/.test(body.secret));
      if (!ok) throw new ApiError("bad_request", provider === "github" ? "secret must be 16-256 printable characters" : "secret must be the whsec_… signing secret");
      secret = body.secret as string;
    } else {
      if (VENDOR_MADE_SECRET.includes(provider)) throw new ApiError("bad_request", `${provider} shows the signing secret when you add the webhook there; pass it as secret`);
      secret = provider === "github" ? githubSecret() : newWebhookSecret();
      made = true;
    }
    const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ingest_sources WHERE account_id = ?").bind(accountId).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_SOURCES) throw new ApiError("conflict", `at most ${MAX_SOURCES} ingest sources per account`);
    const row: SourceRow = { id: `ing_${ulid()}`, account_id: accountId, provider, topic: body.topic, name: (body.name as string | undefined) ?? "", secrets: JSON.stringify([secret]), created_at: Date.now(), last_delivery_at: null };
    await c.env.DB.prepare("INSERT INTO ingest_sources (id, account_id, provider, topic, name, secrets, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(row.id, row.account_id, row.provider, row.topic, row.name, row.secrets, row.created_at).run();
    await audit(c.env, accountId, actorOf(p), "ingest.create", { id: row.id, provider, topic: row.topic });
    return c.json({ ...publicSource(row, c.env.BASE_URL), ...(made ? { secret, note: "Give this secret to the sender. Shown once." } : {}) }, 201);
  });

  app.get("/v1/ingest-sources", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare("SELECT * FROM ingest_sources WHERE account_id = ? ORDER BY created_at DESC").bind(accountId).all<SourceRow>();
    return c.json({ sources: results.map((s) => publicSource(s, c.env.BASE_URL)) });
  });

  app.post("/v1/ingest-sources/:id/secret", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const row = await c.env.DB.prepare("SELECT * FROM ingest_sources WHERE id = ? AND account_id = ?").bind(c.req.param("id"), accountId).first<SourceRow>();
    if (!row) throw new ApiError("not_found");
    const body = (await c.req.json().catch(() => ({}))) as { secret?: unknown };
    const given = typeof body.secret === "string" ? body.secret : undefined;
    if (VENDOR_MADE_SECRET.includes(row.provider) && !given) throw new ApiError("bad_request", "pass the new secret the vendor shows");
    if (given !== undefined && !(row.provider === "github" ? /^[\x21-\x7e]{16,256}$/.test(given) : /^whsec_[A-Za-z0-9+/=]{32,100}$/.test(given))) throw new ApiError("bad_request", "invalid secret");
    const secret = given ?? (row.provider === "github" ? githubSecret() : newWebhookSecret());
    // The previous secret keeps working until the next rotation, so the sender can switch over.
    const secrets = [secret, (JSON.parse(row.secrets) as string[])[0]!];
    await c.env.DB.prepare("UPDATE ingest_sources SET secrets = ? WHERE id = ?").bind(JSON.stringify(secrets), row.id).run();
    await audit(c.env, accountId, actorOf(p), "ingest.rotate", { id: row.id });
    return c.json({ ...publicSource(row, c.env.BASE_URL), ...(given ? {} : { secret, note: "Shown once. The previous secret works until the next rotation." }) });
  });

  app.delete("/v1/ingest-sources/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const r = await c.env.DB.prepare("DELETE FROM ingest_sources WHERE id = ? AND account_id = ?").bind(c.req.param("id"), accountId).run();
    if (!r.meta.changes) throw new ApiError("not_found");
    await audit(c.env, accountId, actorOf(p), "ingest.delete", { id: c.req.param("id") });
    return c.json({ deleted: true });
  });

  app.post("/v1/ingest/:provider/:id", async (c) => {
    const provider = c.req.param("provider") as Provider;
    if (!INGEST_PROVIDERS.includes(provider)) throw new ApiError("not_found");
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) throw new ApiError("bad_request", "delivery too large");
    const row = await c.env.DB.prepare("SELECT * FROM ingest_sources WHERE id = ? AND provider = ?").bind(c.req.param("id"), provider).first<SourceRow>();
    // The same answer for an unknown source and a bad signature: nothing to learn by probing.
    const deliveryId = row ? await verify(provider, JSON.parse(row.secrets) as string[], c.req.raw.headers, raw) : null;
    if (!row || !deliveryId) throw new ApiError("unauthorized", "unknown source or bad signature");
    if (provider === "github" && c.req.header("x-github-event") === "ping") return c.json({ ok: true, ping: true });
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(raw) as Record<string, unknown>; } catch { throw new ApiError("bad_request", "delivery is not JSON"); }
    if (!payload || typeof payload !== "object") throw new ApiError("bad_request", "delivery is not a JSON object");
    const event = thinEvent(provider, c.req.raw.headers, payload);
    const r = await topicStub(c.env, row.topic).publish({
      envelope: { topic: row.topic, title: event.type, message: JSON.stringify({ source: row.id, provider, type: event.type, delivery: deliveryId.slice(0, 120), ...event.fields }), tags: ["ingest", provider, event.type.slice(provider.length + 1, provider.length + 65)] } as never,
      caller: { accountId: row.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
      autoCreateOwner: null, idempotencyKey: `ingest:${row.id}:${deliveryId.slice(0, 120)}`, bodyHash: deliveryId.slice(0, 120), dryRun: false,
      route: { mode: "any", maxCost: null, deny: [], allow: null },
    });
    if (!r.ok) throw new ApiError(r.error.code, r.error.message, r.error.extra);
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE ingest_sources SET last_delivery_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
    return c.json({ ok: true, id: r.value.message.id ?? null }, 202);
  });
}
