/**
 * Evidence in a webhook gate's answer (typ "dba-gate-evidence+jwt", spec/events.md §6): a short
 * statement the approval service signs about one gate request, such as "a witness heard this device
 * at the place". devicebasedauth.org carries it to the site unchanged and never judges it; the site
 * checks it here again, with a key it already trusts.
 */
import { decodeJws, verifyJws } from './jose.js';
import { CLOCK_SKEW, VerificationError } from './credential.js';

export const GATE_EVIDENCE_TYP = 'dba-gate-evidence+jwt';
/** The most pieces in one answer, and the longest one in characters of the compact JWS. */
export const GATE_EVIDENCE_LIMITS = Object.freeze({ pieces: 2, length: 4096 });

const WORD = /^[a-z][a-z0-9_.-]{0,63}$/;
const isTime = value => Number.isSafeInteger(value) && value > 0;
/** Every claim there is: anything else, such as a recording or coordinates, has nowhere to go. */
const CLAIMS = {
  kind: value => typeof value === 'string' && WORD.test(value),
  sub: value => typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value),
  method: value => typeof value === 'string' && WORD.test(value),
  iat: isTime, exp: isTime,
  strength: value => ['low', 'medium', 'high'].includes(value),
  req: value => typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value)
};

const fail = (code, message) => { throw new VerificationError(code, message); };

/**
 * Check one piece of evidence.
 * @param {string} jws the compact JWS
 * @param {{ publicJwk: object, request?: string, now?: number }} options the approval service's key;
 *   the gate request it must be about (gate_request.id of the pending decision); the time in seconds
 * @returns {Promise<{ header: object, payload: { kind: string, sub: string, method: string, iat: number, exp: number, strength: string, req: string } }>}
 * @throws {VerificationError} invalid_format, wrong_type, invalid_signature, invalid_claims,
 *   wrong_request or expired
 */
export async function verifyGateEvidence(jws, { publicJwk, request, now = Math.floor(Date.now() / 1000) }) {
  let decoded;
  try { decoded = decodeJws(jws, GATE_EVIDENCE_LIMITS.length); } catch { fail('invalid_format', `Evidence must be a compact JWS of at most ${GATE_EVIDENCE_LIMITS.length} characters`); }
  const { header, payload } = decoded;
  if (header.typ !== GATE_EVIDENCE_TYP || header.alg !== 'ES256') fail('wrong_type', `Expected typ ${GATE_EVIDENCE_TYP} and alg ES256`);
  let signed = false;
  try { signed = !!await verifyJws(jws, publicJwk, GATE_EVIDENCE_LIMITS.length); } catch { signed = false; }
  if (!signed) fail('invalid_signature', 'Evidence is not signed by the approval service\'s key');
  for (const [claim, valid] of Object.entries(CLAIMS)) if (!valid(payload[claim])) fail('invalid_claims', `Evidence claim ${claim} is missing or not allowed`);
  const extra = Object.keys(payload).filter(claim => !Object.hasOwn(CLAIMS, claim));
  if (extra.length) fail('invalid_claims', `Evidence may hold only ${Object.keys(CLAIMS).join(', ')}`);
  if (request !== undefined && payload.req !== request) fail('wrong_request', 'Evidence is about another gate request');
  if (payload.iat > now + CLOCK_SKEW || payload.exp <= payload.iat) fail('invalid_claims', 'Evidence iat is in the future, or exp is not after it');
  if (payload.exp <= now - CLOCK_SKEW) fail('expired', 'Evidence has expired');
  return { header, payload };
}
