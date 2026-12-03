// Shared site events (devicebasedauth.org B11 J7): subetha's own independent signing keyring.
// SITE_EVENT_KEYS is optional; without it the JWKS is empty and nothing can sign.
import { issuerSigner, jwksFor, type IssuerSigner } from "./vendor/devicebasedauth/issuer.js";
import { signSiteEvent } from "./vendor/devicebasedauth/site-events.js";
import { ApiError } from "./errors.ts";

// Only facts subetha itself knows; transfer events wait on DBA D19.
const TYPES = new Set(["balance.low", "balance.deposited", "account.frozen", "account.link_removed", "endpoint.failed", "credential.revoked"]);
interface Entry { kid: string; jwk: JsonWebKey; retired?: boolean; withdrawn?: boolean }
let cached: { source: string | undefined; keys: Entry[]; signer: { kid: string; signer: Promise<IssuerSigner> } | null } | undefined;
const coordinate = (v: unknown) => typeof v === "string" && v.length === 43 && !/[^A-Za-z0-9_-]/.test(v);
const flag = (v: unknown) => v === undefined || typeof v === "boolean";
const validKey = (k: Entry) => !!k && typeof k.kid === "string" && k.kid.length >= 1 && k.kid.length <= 64 && !/[^A-Za-z0-9_-]/.test(k.kid) &&
  k.jwk?.kty === "EC" && k.jwk.crv === "P-256" && coordinate(k.jwk.x) && coordinate(k.jwk.y) && flag(k.retired) && flag(k.withdrawn) &&
  (!!k.retired || !!k.withdrawn || coordinate(k.jwk.d));

type KeyEnv = { SITE_EVENT_KEYS?: string; BASE_URL?: string };
function keyring(env: KeyEnv) {
  const source = env.SITE_EVENT_KEYS;
  if (cached && cached.source === source) return cached;
  const invalid = (): never => { throw new Error("Site event key configuration is invalid"); };
  if (source !== undefined && typeof source !== "string") invalid();
  if (typeof source === "string" && source.length > 8192) invalid();
  let keys: unknown;
  try { keys = source === undefined || source === "" ? [] : JSON.parse(source); } catch { invalid(); }
  if (!Array.isArray(keys) || keys.length > 4 || new Set(keys.map((k: Entry) => k?.kid)).size !== keys.length || !keys.every(validKey)) invalid();
  cached = { source, keys: keys as Entry[], signer: null };
  return cached;
}

/** Public halves only; retired keys stay trusted, withdrawn keys do not. */
export function siteEventJwks(env: KeyEnv) { return jwksFor(keyring(env).keys.filter((k) => !k.withdrawn)); }

/** Readiness never creates a key or enables a producer on an unconfigured deployment. */
export function siteEventSigningReady(env: KeyEnv) { return keyring(env).keys.some((k) => !k.retired && !k.withdrawn); }

/** Sign one subetha fact. The producing operation prepays first; the issuer is BASE_URL, never caller input. */
export async function signSubethaEvent(env: KeyEnv, event: { acct: string; jti: string; type: string; data: Record<string, unknown> }) {
  if (!TYPES.has(event?.type)) throw new Error("Unsupported subetha event type");
  const ring = keyring(env);
  const active = ring.keys.find((k) => !k.retired && !k.withdrawn);
  if (!active) throw new Error("Site event signing is not configured");
  if (ring.signer?.kid !== active.kid) ring.signer = { kid: active.kid, signer: issuerSigner(active) };
  return signSiteEvent({ iss: env.BASE_URL || "https://subetha.us", acct: event.acct, jti: event.jti, iat: Math.floor(Date.now() / 1000), type: event.type, data: event.data }, await ring.signer.signer);
}

/** Public metadata route; configuration errors never print private key material. */
export function siteEventJwksResponse(env: KeyEnv) {
  try { return Response.json(siteEventJwks(env), { headers: { "Cache-Control": "public, max-age=60", "Access-Control-Allow-Origin": "*" } }); }
  catch { return new ApiError("provider_unavailable", "Site event signing is unavailable").toResponse(); }
}
