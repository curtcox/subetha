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
// `github` (X-Hub-Signature-256) and `azure` (Event Grid: a secret header or `?code=`, its
// validation handshakes, CloudEvents or Event Grid schema; ingest-azure.ts) and `google` (Pub/Sub
// push with Google's OIDC token for the source's service account; ingest-google.ts).
import type { Context, Hono } from "hono";
import { isTopic, ulid } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { hmacSha256Hex, timingSafeEqual } from "./crypto.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { AZURE_MAX_EVENTS, allowedOrigin, azureEvents, azureSecretMatches, azureThin, azureValidationCode } from "./ingest-azure.ts";
import { googlePushVerified, googleThin, SERVICE_ACCOUNT } from "./ingest-google.ts";
import { newWebhookSecret, verifyStandardWebhook } from "./vendor/devicebasedauth/standard-webhooks.js";
import type { PrincipalFn, Vars } from "./http.ts";
import { resolveMe } from "./me-topic.ts";


const INGEST_PROVIDERS = ["standard", "anthropic", "openai", "github", "azure", "google"] as const;
type Provider = (typeof INGEST_PROVIDERS)[number];
const MAX_BODY = 256 * 1024;
const MAX_SOURCES = 50;
// The vendor shows its own secret for these, so the account owner pastes it in.
// Google's is the push subscription's service account email (not a secret).
const VENDOR_MADE_SECRET: Provider[] = ["anthropic", "openai", "google"];

interface SourceRow { id: string; account_id: string; provider: Provider; topic: string; name: string; secrets: string; created_at: number; last_delivery_at: number | null }

const publicSource = (s: SourceRow, baseUrl: string) => ({ id: s.id, provider: s.provider, topic: s.topic, name: s.name, url: `${baseUrl}/v1/ingest/${s.provider}/${s.id}`, created_at: s.created_at, last_delivery_at: s.last_delivery_at });

function hexSecret(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// GitHub and Azure take a plain shared secret (Azure's may sit in a URL, so URL-safe only); the
// Standard Webhooks senders a `whsec_…` signing secret.
const SECRET_RULES: Partial<Record<Provider, [RegExp, string]>> = {
  github: [/^[\x21-\x7e]{16,256}$/, "secret must be 16-256 printable characters"],
  azure: [/^[A-Za-z0-9._~-]{16,256}$/, "secret must be 16-256 URL-safe characters (letters, digits, . _ ~ -)"],
  google: [SERVICE_ACCOUNT, "secret must be the push subscription's service account email (…@….iam.gserviceaccount.com)"],
};
const secretRule = (p: Provider): [RegExp, string] => SECRET_RULES[p] ?? [/^whsec_[A-Za-z0-9+/=]{32,100}$/, "secret must be the whsec_… signing secret"];
const makeSecret = (p: Provider) => (SECRET_RULES[p] ? hexSecret() : newWebhookSecret());

/** Publish one thin event on the source's topic, once per delivery id. */
async function publishThin(c: Context<Vars>, row: SourceRow, event: { type: string; fields: Record<string, string> }, deliveryId: string): Promise<string | null> {
  const provider = row.provider;
  const r = await topicStub(c.env, row.topic).publish({
    envelope: { topic: row.topic, title: event.type, message: JSON.stringify({ source: row.id, provider, type: event.type, delivery: deliveryId.slice(0, 120), ...event.fields }), tags: ["ingest", provider, event.type.slice(provider.length + 1, provider.length + 65)] } as never,
    caller: { accountId: row.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
    autoCreateOwner: null, idempotencyKey: `ingest:${row.id}:${deliveryId.slice(0, 120)}`, bodyHash: deliveryId.slice(0, 120), dryRun: false,
    route: { mode: "any", maxCost: null, deny: [], allow: null },
  });
  if (!r.ok) throw new ApiError(r.error.code, r.error.message, r.error.extra);
  return r.value.message.id ?? null;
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
function thinEvent(provider: Provider, headers: Headers, payload: Record<string, unknown>): { type: string; fields: Record<string, string> } {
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
    body.topic = await resolveMe(c.env, p, body.topic);
    if (!INGEST_PROVIDERS.includes(body.provider as Provider)) throw new ApiError("bad_request", `provider must be one of ${INGEST_PROVIDERS.join(", ")}`);
    const provider = body.provider as Provider;
    if (typeof body.topic !== "string" || !isTopic(body.topic)) throw new ApiError("invalid_topic");
    const meta = await topicStub(c.env, body.topic).getMeta();
    if (!meta || meta.owner !== accountId) throw new ApiError("forbidden", "topic must be a topic you own");
    if (body.name !== undefined && (typeof body.name !== "string" || body.name.length > 100)) throw new ApiError("bad_request", "name must be a string of up to 100 characters");
    let secret: string;
    let made = false;
    if (body.secret !== undefined) {
      const [rule, message] = secretRule(provider);
      if (typeof body.secret !== "string" || !rule.test(body.secret)) throw new ApiError("bad_request", message);
      secret = body.secret as string;
    } else {
      if (provider === "google") throw new ApiError("bad_request", "pass the push subscription's service account email as secret");
      if (VENDOR_MADE_SECRET.includes(provider)) throw new ApiError("bad_request", `${provider} shows the signing secret when you add the webhook there; pass it as secret`);
      secret = makeSecret(provider);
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
    if (given !== undefined && !secretRule(row.provider)[0].test(given)) throw new ApiError("bad_request", "invalid secret");
    const secret = given ?? makeSecret(row.provider);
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

  // Event Grid's CloudEvents abuse-protection handshake (app.ts lets this OPTIONS through CORS).
  app.options("/v1/ingest/azure/:id", async (c) => {
    const row = await c.env.DB.prepare("SELECT id FROM ingest_sources WHERE id = ? AND provider = 'azure'").bind(c.req.param("id")).first();
    const answer = row ? allowedOrigin(c.req.raw.headers) : null;
    if (!answer) throw new ApiError("not_found");
    return answer;
  });

  app.post("/v1/ingest/azure/:id", async (c) => {
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) throw new ApiError("bad_request", "delivery too large");
    const row = await c.env.DB.prepare("SELECT * FROM ingest_sources WHERE id = ? AND provider = 'azure'").bind(c.req.param("id")).first<SourceRow>();
    if (!row || !azureSecretMatches(new URL(c.req.url), c.req.raw.headers, JSON.parse(row.secrets) as string[])) throw new ApiError("unauthorized", "unknown source or bad signature");
    let events: Record<string, unknown>[] | null;
    try { events = azureEvents(JSON.parse(raw)); } catch { throw new ApiError("bad_request", "delivery is not JSON"); }
    if (!events) throw new ApiError("bad_request", "delivery must be an event or a batch of events, each with an id");
    const code = azureValidationCode(events);
    if (code !== null) return c.json({ validationResponse: code });
    if (events.length > AZURE_MAX_EVENTS) throw new ApiError("bad_request", `at most ${AZURE_MAX_EVENTS} events per delivery; lower the subscription's max events per batch`);
    // A failure part way through makes Event Grid retry the batch; events already published are
    // published once (their ids are the idempotency keys).
    const ids: (string | null)[] = [];
    for (const e of events) { const thin = azureThin(e); ids.push(await publishThin(c, row, thin, thin.id)); }
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE ingest_sources SET last_delivery_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
    return c.json({ ok: true, ids }, 202);
  });

  app.post("/v1/ingest/google/:id", async (c) => {
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) throw new ApiError("bad_request", "delivery too large");
    const row = await c.env.DB.prepare("SELECT * FROM ingest_sources WHERE id = ? AND provider = 'google'").bind(c.req.param("id")).first<SourceRow>();
    const audience = `${c.env.BASE_URL}/v1/ingest/google/${c.req.param("id")}`;
    if (!row || !(await googlePushVerified(c.req.raw.headers, audience, JSON.parse(row.secrets) as string[]))) throw new ApiError("unauthorized", "unknown source or bad token");
    let thin: ReturnType<typeof googleThin>;
    try { thin = googleThin(JSON.parse(raw)); } catch { throw new ApiError("bad_request", "delivery is not JSON"); }
    if (!thin) throw new ApiError("bad_request", "delivery must be a Pub/Sub push with message.messageId");
    const id = await publishThin(c, row, thin, thin.id);
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE ingest_sources SET last_delivery_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
    return c.json({ ok: true, id }, 202);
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
    const id = await publishThin(c, row, thinEvent(provider, c.req.raw.headers, payload), deliveryId);
    c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE ingest_sources SET last_delivery_at = ? WHERE id = ?").bind(Date.now(), row.id).run());
    return c.json({ ok: true, id }, 202);
  });
}

/** Queries on ingest_sources used outside this module. */
export const ingestSourceQueries = {
  exportForAccount: (db: D1Database) => db.prepare("SELECT id, provider, topic, name, created_at, last_delivery_at FROM ingest_sources WHERE account_id = ? ORDER BY created_at DESC"),
  changeAccount: (db: D1Database) => db.prepare("UPDATE ingest_sources SET account_id = ?3 WHERE topic = ?1 AND account_id = ?2"),
  deleteForAccount: (db: D1Database) => db.prepare("DELETE FROM ingest_sources WHERE account_id = ?"),
};
