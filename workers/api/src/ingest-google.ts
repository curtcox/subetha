// Google Cloud Pub/Sub push deliveries to an ingest source (device-based-auth B16 GO4,
// todo/google_integration.md §8.3): any Pub/Sub topic in the customer's own project (Cloud Build,
// Cloud Storage notifications, Eventarc Advanced, budget alerts) pushes to /v1/ingest/google/<id>.
//
// Pub/Sub signs each push with a Google-issued OIDC token (Authorization: Bearer) for the service
// account the push subscription names, audience as configured (subetha checks the source's own
// URL, Pub/Sub's default). The source stores that service account's email, not a secret. Only a
// thin event goes on the topic: ids, the subscription and up to eight attributes, never `data`.
import { verifyJwt } from "./vendor/devicebasedauth/jwt.js";

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
export const SERVICE_ACCOUNT = /^[a-z0-9][a-z0-9._-]{0,99}@[a-z0-9][a-z0-9.-]{0,99}\.gserviceaccount\.com$/;
const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type Jwks = { keys: JsonWebKey[] };
let cache: { at: number; jwks: Jwks } | null = null;

async function googleKeys(refresh = false): Promise<Jwks> {
  if (cache && !refresh && Date.now() - cache.at < 3_600_000) return cache.jwks;
  const r = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`Google keys answered HTTP ${r.status}`);
  cache = { at: Date.now(), jwks: (await r.json()) as Jwks };
  return cache.jwks;
}

/** Test hook: forget the cached keys. */
export const forgetGoogleKeys = () => { cache = null; };

/**
 * Whether the push carries a valid Google OIDC token for one of the source's service accounts
 * with the source's URL as audience. Keys are fetched again once when the token names an unknown key.
 */
export async function googlePushVerified(headers: Headers, audience: string, serviceAccounts: string[]): Promise<boolean> {
  const token = /^Bearer ([A-Za-z0-9_.-]{20,8192})$/.exec(headers.get("authorization") ?? "")?.[1];
  if (!token) return false;
  for (const refresh of [false, true]) {
    try {
      const { payload } = await verifyJwt(token, await googleKeys(refresh), { audience, algs: ["RS256"], maxLifetime: 3700 });
      const p = payload as { iss?: string; email?: string; email_verified?: boolean };
      return ISSUERS.includes(p.iss ?? "") && p.email_verified === true && serviceAccounts.includes(p.email ?? "");
    } catch (e) {
      if ((e as Error).message !== "unknown_key" || refresh) return false;
    }
  }
  return false;
}

const str = (v: unknown, n = 120) => (typeof v === "string" ? v.slice(0, n) : typeof v === "number" ? String(v) : undefined);

/** The push body's message, or null when the body is not a Pub/Sub push. */
export function googleThin(body: unknown): { id: string; type: string; fields: Record<string, string> } | null {
  const b = body as { message?: { messageId?: unknown; message_id?: unknown; publishTime?: unknown; attributes?: unknown }; subscription?: unknown } | null;
  const m = b?.message;
  const id = str(m?.messageId ?? m?.message_id);
  if (!m || !id) return null;
  const attributes = m.attributes && typeof m.attributes === "object" && !Array.isArray(m.attributes) ? (m.attributes as Record<string, unknown>) : {};
  const fields: Record<string, string> = { message_id: id };
  const sub = str(b?.subscription, 255); if (sub) fields.subscription = sub;
  const at = str(m.publishTime); if (at) fields.publish_time = at;
  for (const [k, v] of Object.entries(attributes).filter(([k]) => ATTRIBUTE.test(k)).slice(0, 8)) {
    const s = str(v); if (s !== undefined) fields[`attr_${k}`] = s;
  }
  // Cloud Storage notifications and Eventarc name their event; plain messages are pubsub.message.
  const kind = str(attributes.eventType ?? attributes["ce-type"] ?? attributes.type, 100) ?? "pubsub.message";
  return { id, type: `google.${kind}`, fields };
}
