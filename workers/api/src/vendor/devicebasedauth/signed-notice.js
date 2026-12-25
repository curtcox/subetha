/**
 * Opening a notice one site signs for another with its issuer key: a bounded compact JWS of one
 * type, checked against keys the receiver was configured with (leaked-keys.js, site-events.js).
 * What the notice says is the caller's to check. No HTTP.
 */
import { decodeJws, verifyJws } from './jose.js';
import { VerificationError } from './credential.js';

const fail = (code, message) => { throw new VerificationError(code, message); };

/** The trusted keys a header names: none unless its kid is a short string. */
const trustedKeys = (jwks, kid) => typeof kid === 'string' && kid.length > 0 && kid.length <= 128 && Array.isArray(jwks?.keys) ? jwks.keys.filter(key => key?.kid === kid) : [];

/**
 * Decode `jws` and check its type, that it uses no JWS extension, and its signature by the one
 * trusted key its kid names. `label` names the notice in the errors.
 * @returns {Promise<{ header: object, payload: object }>} or throws VerificationError
 */
export async function openSignedNotice(jws, { typ, maxLength, jwks, label }) {
  let decoded;
  try { decoded = decodeJws(jws, maxLength); } catch { fail('invalid_format', `${label} is not a bounded compact JWS`); }
  const { header } = decoded;
  if (header.typ !== typ) fail('wrong_type', `Expected typ ${typ}`);
  if (header.crit !== undefined || header.b64 !== undefined) fail('invalid_format', 'Unsupported JWS extension');
  const keys = trustedKeys(jwks, header.kid);
  if (keys.length !== 1) fail('unknown_kid', `${label} must name one trusted key`);
  let valid = false;
  try { valid = await verifyJws(jws, keys[0], maxLength); } catch { /* Malformed trusted key fails closed. */ }
  if (!valid) fail('invalid_signature', `${label} signature does not verify`);
  return decoded;
}
