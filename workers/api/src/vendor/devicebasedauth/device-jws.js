import { decodeJws, jwkThumbprint, verifyJws } from './jose.js';
import { VerificationError } from './credential.js';

/**
 * What every JWS signed by a device's key is checked for first (messages, peer proofs): its type,
 * that the key in its header is the credential's, the signature, and that it names the credential.
 * `what` names it in messages; `invalid` is the code for a malformed header. Returns { header, payload }.
 */
export async function verifyDeviceJws(jws, { typ, credential, what, invalid, maxLength }) {
  const fail = (code, message) => { throw new VerificationError(code, `${what} ${message}`); };
  let decoded;
  try { decoded = decodeJws(jws, maxLength); } catch { fail('invalid_format', 'is not a compact JWS'); }
  const { header } = decoded;
  if (header.typ !== typ || header.alg !== 'ES256') fail('wrong_type', `must have typ ${typ} and alg ES256`);
  let thumbprint;
  try { thumbprint = await jwkThumbprint(header.jwk); } catch { fail(invalid, 'header jwk is not a P-256 key'); }
  if (!credential || typeof credential.cnf?.jkt !== 'string' || thumbprint !== credential.cnf.jkt) fail('key_mismatch', 'was not signed by the credential key');
  let signed = false;
  try { signed = !!await verifyJws(jws, header.jwk, maxLength); } catch { signed = false; }
  if (!signed) fail('invalid_signature', 'signature does not verify');
  if (header.cid !== credential.cid) fail('wrong_credential', 'names another credential');
  return decoded;
}
