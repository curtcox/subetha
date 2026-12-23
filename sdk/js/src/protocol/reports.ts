// Problem reports (REPORTS_PLAN.md): what the client and the relay must agree on. A report is JSON
// sealed to the topic owner's public key, so the relay can check its shape but never its contents.
import { base64urlDecode, base64urlEncode, utf8 } from "./encoding.ts";
import type { SealingPublicJwk } from "./sealed.ts";

/** The most a report may hold before it is sealed. */
export const MAX_REPORT_BYTES = 44 * 1024;
/** The most `POST /v1/reports` takes: a full report once sealed, and its envelope. */
export const MAX_REPORT_REQUEST_BYTES = 64 * 1024;

export const REPORT_DEFAULTS = {
  retention_days: 30, per_hour: 5, per_day: 20, address_per_day: 60, daily_cap_micros: 20_000,
} as const;

const DIGITS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const REPORT_ID_RE = /^R-[0-9A-HJKMNP-TV-Z]{12}$/;
/** What a device calls itself to one topic: 32 random bytes, base64url. */
export const REPORT_DEVICE_RE = /^[A-Za-z0-9_-]{43}$/;

/** A new report number, short enough to read out: `R-` and 60 random bits. */
export function newReportId(): string {
  return `R-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => DIGITS[b & 31]).join("")}`;
}

/** The name of a sealing key: its RFC 7638 thumbprint. */
export async function sealingKeyId(jwk: SealingPublicJwk): Promise<string> {
  const text = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text) as BufferSource)));
}

const hasOnly = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.keys(v).sort().join() === [...keys].sort().join();

/** Is this a public P-256 JWK and nothing more? (Whether the point is on the curve takes an import.) */
export function isSealingKeyShape(v: unknown): v is SealingPublicJwk {
  return hasOnly(v, ["kty", "crv", "x", "y"]) && v.kty === "EC" && v.crv === "P-256"
    && [v.x, v.y].every((n) => typeof n === "string" && REPORT_DEVICE_RE.test(n));
}

/**
 * Is `s` what `sealTo` makes, with nothing readable in it? The header may hold only the algorithm
 * and a one-time public key, so nobody can store plain text by calling it a header.
 */
export function isSealedReport(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = /^([A-Za-z0-9_-]{1,400})\.\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}$/.exec(s);
  if (!m) return false;
  try {
    const header: unknown = JSON.parse(new TextDecoder().decode(base64urlDecode(m[1]!)));
    return hasOnly(header, ["alg", "enc", "epk"]) && header.alg === "ECDH-ES" && header.enc === "A256GCM" && isSealingKeyShape(header.epk);
  } catch {
    return false;
  }
}
