// Leaked-key notices (STATUS B12 GH8; todo/github_integration.md §12): devicebasedauth.org receives
// GitHub's secret scanning reports and forwards each sibling's keys to that site in a bounded JWS
// signed with DBA's issuer key. The site revokes a key it finds live and answers one label per key.
// Keys come from trusted receiver config; this module makes no HTTP calls.
import { decodeJws, verifyJws, signJws } from './jose.js';
import { VerificationError, CLOCK_SKEW } from './credential.js';

export const LEAKED_KEYS_TYP = 'leaked-keys+jwt';
export const LEAKED_KEYS_MAX_AGE = 600;
export const LEAKED_KEYS_MAX = 50;
export const LEAKED_KEYS_MAX_LENGTH = 65536;
export const LEAKED_KEY_LABELS = Object.freeze(['true_positive', 'false_positive']);

const fail = (code, message) => { throw new VerificationError(code, message); };
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const identifier = value => text(value, 128) && !/[^A-Za-z0-9_.:-]/.test(value);
const ORIGIN = /^(?:https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::[1-9][0-9]{0,4})?$/;

/** Shape only: { iss, aud (the site's name), jti, iat, keys: [{ token, type, url?, source? }] }. */
export function validateLeakedKeysPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['payload must be an object'];
  const problems = [];
  if (typeof payload.iss !== 'string' || !ORIGIN.test(payload.iss)) problems.push('iss must be an HTTPS origin (or HTTP loopback)');
  if (!identifier(payload.aud)) problems.push('aud must name the site');
  if (!identifier(payload.jti)) problems.push('jti must be an identifier');
  if (!Number.isSafeInteger(payload.iat) || payload.iat < 0) problems.push('iat must be a NumericDate');
  if (!Array.isArray(payload.keys) || payload.keys.length < 1 || payload.keys.length > LEAKED_KEYS_MAX) problems.push(`keys must hold 1-${LEAKED_KEYS_MAX} keys`);
  else if (!payload.keys.every(k => k && typeof k === 'object' && text(k.token, 1024) && text(k.type, 128) && (k.url === undefined || text(k.url, 2048)) && (k.source === undefined || text(k.source, 64)))) problems.push('each key needs token and type (url and source optional)');
  return problems;
}

/** Sign a notice with the issuer's active key (`signer`: { kid, key }). */
export async function signLeakedKeys(payload, signer) {
  const problems = validateLeakedKeysPayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  return signJws({ typ: LEAKED_KEYS_TYP, kid: signer.kid }, payload, signer.key);
}

/**
 * Verify a notice for `audience` (the receiving site's name) from `issuer` against trusted `jwks`.
 * Returns { header, payload }; throws VerificationError otherwise.
 */
export async function verifyLeakedKeys(jws, { jwks, issuer, audience, now = Math.floor(Date.now() / 1000) } = {}) {
  let decoded;
  try { decoded = decodeJws(jws, LEAKED_KEYS_MAX_LENGTH); } catch { fail('invalid_format', 'Leaked-key notice is not a bounded compact JWS'); }
  const { header, payload } = decoded;
  if (header.typ !== LEAKED_KEYS_TYP) fail('wrong_type', `Expected typ ${LEAKED_KEYS_TYP}`);
  if (header.crit !== undefined || header.b64 !== undefined) fail('invalid_format', 'Unsupported JWS extension');
  const keys = typeof header.kid === 'string' && header.kid.length > 0 && header.kid.length <= 128 && Array.isArray(jwks?.keys) ? jwks.keys.filter(key => key?.kid === header.kid) : [];
  if (keys.length !== 1) fail('unknown_kid', 'Expected one trusted key for the notice kid');
  let valid = false;
  try { valid = await verifyJws(jws, keys[0], LEAKED_KEYS_MAX_LENGTH); } catch { /* Malformed trusted key fails closed. */ }
  if (!valid) fail('invalid_signature', 'Leaked-key notice signature does not verify');
  if (typeof issuer !== 'string' || payload.iss !== issuer) fail('wrong_issuer', 'Leaked-key notice is not from the configured issuer');
  const problems = validateLeakedKeysPayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (payload.aud !== audience) fail('wrong_audience', 'Leaked-key notice is for another site');
  if (!Number.isSafeInteger(now) || now < 0) fail('invalid_options', 'now must be a NumericDate');
  if (payload.iat > now + CLOCK_SKEW || payload.iat < now - LEAKED_KEYS_MAX_AGE) fail('stale_notice', 'Leaked-key notice is too old or from the future');
  return { header, payload };
}
