/**
 * Device statements (typ "dba-statement+jwt", spec/credential.md §10): a payload chosen by a
 * relying party, signed by the device key of a credential, so the relying party holds evidence it
 * can check offline instead of devicebasedauth.org's word (task ^g6-statements).
 */
import { decodeJws, jwkThumbprint, publicJwk, signJws, verifyJws } from './jose.js';
import { CLOCK_SKEW, VerificationError } from './credential.js';

export const STATEMENT_TYP = 'dba-statement+jwt';
/** Default freshness window for a statement's iat, in seconds. */
export const STATEMENT_MAX_AGE = 300;
/** Largest statement accepted, in characters of the compact JWS. */
export const STATEMENT_MAX_LENGTH = 16384;

const fail = (code, message) => { throw new VerificationError(code, message); };
const credentialPayload = credential => (typeof credential === 'string' ? decodeJws(credential).payload : credential);

/**
 * Sign a statement with the device key of a credential.
 * options: { privateKey (CryptoKey or external signer), publicJwk, credential (compact JWS or its
 * payload), aud (one of the credential's audiences), payload (plain object), now (seconds) }.
 * The signer sets aud and iat; a payload that names another aud is refused.
 * Throws an Error with code audience_not_granted or invalid_payload.
 */
export async function createStatement({ privateKey, publicJwk: jwk, credential, aud, payload = {}, now = Math.floor(Date.now() / 1000) }) {
  const claims = credentialPayload(credential);
  const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
  if (typeof claims?.cid !== 'string' || !Array.isArray(claims.aud)) refuse('invalid_payload', 'A device credential is required');
  if (typeof aud !== 'string' || !claims.aud.includes(aud)) refuse('audience_not_granted', `The credential is not valid for ${aud}`);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) refuse('invalid_payload', 'payload must be a JSON object');
  if (payload.aud !== undefined && payload.aud !== aud) refuse('invalid_payload', 'payload.aud must be left out or equal aud');
  const jws = await signJws({ typ: STATEMENT_TYP, cid: claims.cid, jwk: publicJwk(jwk) }, { ...payload, aud, iat: now }, privateKey);
  if (jws.length > STATEMENT_MAX_LENGTH) refuse('invalid_payload', `A statement may be at most ${STATEMENT_MAX_LENGTH} characters`);
  return jws;
}

/** Check that the credential's device key signed the statement: its thumbprint first, then the signature. */
async function checkDeviceKey(jws, jwk, credential) {
  let thumbprint;
  try { thumbprint = await jwkThumbprint(jwk); } catch { fail('invalid_statement', 'Statement header jwk is not a P-256 key'); }
  if (!credential || typeof credential.cnf?.jkt !== 'string' || thumbprint !== credential.cnf.jkt) fail('key_mismatch', 'Statement was not signed by the credential key');
  let signed = false;
  try { signed = !!await verifyJws(jws, jwk, STATEMENT_MAX_LENGTH); } catch { signed = false; }
  if (!signed) fail('invalid_signature', 'Statement signature does not verify');
}

/**
 * Verify a statement against an already-verified device credential payload (check the credential,
 * including revocation, first: createVerifier's verifyStatement does both).
 * options: { credential (payload), audience, maxAgeSeconds (default 300), now (seconds) }.
 * Returns { header, payload }; throws VerificationError.
 */
export async function verifyStatement(jws, { credential, audience, maxAgeSeconds = STATEMENT_MAX_AGE, now = Math.floor(Date.now() / 1000) } = {}) {
  let decoded;
  try { decoded = decodeJws(jws, STATEMENT_MAX_LENGTH); } catch { fail('invalid_format', 'Statement is not a compact JWS'); }
  const { header, payload } = decoded;
  if (header.typ !== STATEMENT_TYP || header.alg !== 'ES256') fail('wrong_type', `Expected typ ${STATEMENT_TYP} and alg ES256`);
  await checkDeviceKey(jws, header.jwk, credential);
  if (header.cid !== credential.cid) fail('wrong_credential', 'Statement names another credential');
  if (typeof payload.aud !== 'string' || !Number.isSafeInteger(payload.iat)) fail('invalid_statement', 'Statement needs aud (a string) and iat (a NumericDate)');
  if (!Array.isArray(credential.aud) || !credential.aud.includes(payload.aud) || (audience !== undefined && payload.aud !== audience)) fail('wrong_audience', `Statement is not for ${audience ?? 'this credential'}`);
  if (payload.iat > now + CLOCK_SKEW || payload.iat < now - maxAgeSeconds - CLOCK_SKEW) fail('stale_statement', 'Statement iat is outside the allowed window');
  return { header, payload };
}
