/** What every token devicebasedauth.org issues has in common: a known signing key, typ and issuer. */
import { decodeJws, verifyJws } from './jose.js';

/** A verification failure with a stable machine-readable code. */
export class VerificationError extends Error {
  constructor(code, message = code) { super(message); this.code = code; }
}

export const fail = (code, message) => { throw new VerificationError(code, message); };

/**
 * Check a token's typ, signature (a kid from `jwks`) and issuer, in that order; its claims are the
 * caller's to check. `name` starts the messages about its form. Returns { header, payload }.
 */
export async function verifyIssued(jws, { jwks, issuer, typs, name = '' }) {
  const about = text => name ? `${name} ${text}` : text[0].toUpperCase() + text.slice(1);
  let decoded;
  try { decoded = decodeJws(jws); } catch { fail('invalid_format', name ? `${name} is not a compact JWS` : 'Not a compact JWS'); }
  const { header, payload } = decoded;
  if (!typs.includes(header.typ)) fail('wrong_type', `Expected typ ${typs.join(' or ')}`);
  const jwk = jwks?.keys?.find(k => k.kid === header.kid);
  if (!jwk) fail('unknown_kid', `Unknown signing key ${header.kid}`);
  if (!await verifyJws(jws, jwk)) fail('invalid_signature', about('signature does not verify'));
  if (payload.iss !== issuer) fail('wrong_issuer', `Issuer is not ${issuer}`);
  return { header, payload };
}
