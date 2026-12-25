/**
 * Device credentials (typ "dba-device+jwt"), short-lived access tokens (typ "dba-access+jwt")
 * and DPoP proofs (RFC 9449, typ "dpop+jwt"). See spec/credential.md.
 */
import { decodeJws, verifyJws, jwkThumbprint, sha256b64u, signJws, publicJwk, b64u } from './jose.js';
import { validateGrants, VOCABULARY_VERSIONS, grantsUseNet, grantsWaitLong, grantsUsePolygons, grantsUseNamedLists } from './grants.js';
import { validateSubjectClaims } from './subjects.js';
import { VerificationError, fail, verifyIssued } from './issued.js';

export { VerificationError };

export const CREDENTIAL_TYP = 'dba-device+jwt';
export const ACCESS_TYP = 'dba-access+jwt';
/** Connector tokens (spec/credential.md §6d): bearer, one audience, for an MCP client the owner connected. */
export const CONNECTOR_TYP = 'at+jwt';
export const PROOF_TYP = 'dpop+jwt';
export const STATUS_LIST_TYP = 'statuslist+jwt';
export const CONFIRMATION_TYP = 'dba-confirmation+jwt';
export const DEFAULT_ISSUER = 'https://devicebasedauth.org';
export const CLOCK_SKEW = 60;
export const PROOF_MAX_AGE = 60;

/** Largest status-list index a credential may carry (spec/credential.md §7). */
export const MAX_STATUS_INDEX = 2 ** 31 - 1;

/** Decode a credential or access token for display. Does NOT verify anything. */
export function inspectCredential(jws) {
  const { header, payload } = decodeJws(jws);
  return { header, payload };
}

/** What a grant may use only from vocabulary version 2 on, first match reported. */
const NEEDS_VERSION_2 = [
  [grantsUseNet, 'ver must be 2 when a grant uses net'],
  [grantsWaitLong, 'ver must be 2 when a gate entry waits over a day'],
  [grantsUsePolygons, 'ver must be 2 when an area is a polygon'],
  [grantsUseNamedLists, 'ver must be 2 when a grant names an area or hours list']
];

function versionProblems({ ver, grants }) {
  if (!VOCABULARY_VERSIONS.includes(ver)) return ['ver must be 1 or 2'];
  const found = ver === 1 && NEEDS_VERSION_2.find(([uses]) => uses(grants));
  return found ? [found[1]] : [];
}

function statusProblems(status) {
  const ok = status && Number.isSafeInteger(status.idx) && status.idx >= 0 && status.idx <= MAX_STATUS_INDEX && typeof status.uri === 'string';
  return ok ? [] : ['status.status_list must have idx (0 to 2^31-1) and uri'];
}

/** A non-empty string of at most `max` characters. */
const isText = (value, max) => typeof value === 'string' && value !== '' && value.length <= max;

/** What only connector tokens carry (spec/credential.md §6d). */
function connectorProblems({ svc, client_id, aud, cnf }) {
  const errors = [];
  if (svc !== 'connector') errors.push('svc must be connector');
  if (!isText(client_id, 512)) errors.push('client_id is missing or malformed');
  if (Array.isArray(aud) && aud.length !== 1) errors.push('aud must name exactly one audience');
  if (cnf !== undefined && !(cnf && typeof cnf === 'object' && !Array.isArray(cnf) && isText(cnf.ca, 256))) errors.push('cnf.ca must be a non-empty string (at most 256 characters)');
  return errors;
}

/** Structural checks shared by issuers (before signing) and verifiers (after). */
export function validateCredentialPayload(payload, { typ = CREDENTIAL_TYP } = {}) {
  const errors = [];
  const str = (k, re) => { if (typeof payload[k] !== 'string' || (re && !re.test(payload[k]))) errors.push(`${k} is missing or malformed`); };
  str('iss'); str('sub', /^dev_[A-Za-z0-9]{8,64}$/); str('acct', /^[A-Za-z0-9_-]{1,128}$/); str('jti'); str('cid', /^crd_[A-Za-z0-9]{8,64}$/);
  for (const k of ['iat', 'nbf', 'exp']) if (!Number.isSafeInteger(payload[k])) errors.push(`${k} must be a NumericDate`);
  if (!Array.isArray(payload.aud) || payload.aud.length === 0 || payload.aud.some(a => typeof a !== 'string')) errors.push('aud must be a list of audiences');
  if (payload.exp <= payload.nbf) errors.push('exp must be after nbf');
  errors.push(...versionProblems(payload), ...statusProblems(payload.status?.status_list));
  if (typ === CREDENTIAL_TYP && typeof payload.cnf?.jkt !== 'string') errors.push('cnf.jkt is required');
  if (typ === CONNECTOR_TYP) errors.push(...connectorProblems(payload));
  const grantErrors = validateGrants(payload.grants);
  errors.push(...grantErrors);
  if (!grantErrors.length) validateSubjectClaims(payload, errors);
  return errors;
}

/** The typs each `typ` option takes; 'any' never includes connector tokens: a site takes those only when it asks for them. */
const TYPS_TAKEN = { device: [CREDENTIAL_TYP], access: [ACCESS_TYP], connector: [CONNECTOR_TYP], any: [CREDENTIAL_TYP, ACCESS_TYP] };

/**
 * Verify a credential or access token signature and claims.
 * options: { jwks: {keys:[...]}, issuer, audience, now (seconds), typ: 'device'|'access'|'connector'|'any' }
 * Revocation is checked separately (status lists, or online).
 */
export async function verifyCredential(jws, { jwks, issuer = DEFAULT_ISSUER, audience, now = Math.floor(Date.now() / 1000), typ = 'device' } = {}) {
  const { header, payload } = await verifyIssued(jws, { jwks, issuer, typs: TYPS_TAKEN[typ] ?? TYPS_TAKEN.device });
  const problems = validateCredentialPayload(payload, { typ: header.typ });
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (audience !== undefined && !payload.aud.includes(audience)) fail('wrong_audience', `Not valid for ${audience}`);
  if (now + CLOCK_SKEW < payload.nbf) fail('not_yet_valid', 'Credential is not valid yet');
  if (now - CLOCK_SKEW >= payload.exp) fail('expired', 'Credential has expired');
  return { header, payload };
}

function confirmationProblems({ cid, sub, cnf, iat, exp, by_timeout, aud }) {
  const problems = [];
  if (typeof cid !== 'string' || typeof sub !== 'string' || typeof cnf?.jkt !== 'string') problems.push('cid, sub and cnf.jkt are required');
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat) problems.push('iat and exp must be NumericDates with exp after iat');
  if (typeof by_timeout !== 'boolean') problems.push('by_timeout must be true or false');
  if (!Array.isArray(aud) || aud.some(a => typeof a !== 'string')) problems.push('aud must be a list of audiences');
  return problems;
}

/**
 * Verify a confirmation (typ "dba-confirmation+jwt", spec/credential.md §9) for an
 * already-verified device credential payload: issuer signature, issuer, and the binding to the
 * credential (same cid, sub and cnf.jkt). Time is not checked here: the evaluator compares
 * iat/exp with its clock (spec/evaluation.md §3.6), as DBA does with its own record online.
 * Returns { header, payload }.
 */
export async function verifyConfirmation(jws, { jwks, issuer = DEFAULT_ISSUER, credential, audience } = {}) {
  const { header, payload } = await verifyIssued(jws, { jwks, issuer, typs: [CONFIRMATION_TYP], name: 'Confirmation' });
  const problems = confirmationProblems(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (!credential || payload.cid !== credential.cid || payload.sub !== credential.sub) fail('wrong_credential', 'Confirmation is for another credential');
  if (payload.cnf.jkt !== credential.cnf?.jkt) fail('key_mismatch', 'Confirmation is for another device key');
  if (audience !== undefined && !payload.aud.includes(audience)) fail('wrong_audience', `Confirmation is not valid for ${audience}`);
  return { header, payload };
}

/** Normalize a URL for htu: scheme, host and path only (RFC 9449 §4.3). */
export function htu(url) { const u = new URL(url); return `${u.protocol}//${u.host}${u.pathname}`; }

/**
 * Create a DPoP proof for one request with the device key.
 * options: { method, url, credential (to bind with ath), nonce, location: {lat, lon, acc_m, t}, now, jti }
 */
export async function createProof({ privateKey, publicJwk: jwk, method, url, credential, nonce, location, now = Math.floor(Date.now() / 1000), jti }) {
  const payload = { jti: jti || b64u(crypto.getRandomValues(new Uint8Array(16))), htm: method.toUpperCase(), htu: htu(url), iat: now };
  if (credential) payload.ath = await sha256b64u(credential);
  if (nonce) payload.nonce = nonce;
  if (location) payload.loc = location;
  return signJws({ typ: PROOF_TYP, jwk: publicJwk(jwk) }, payload, privateKey);
}

/** A tiny in-memory jti replay cache, per isolate/process. */
export class ReplayCache {
  constructor(ttlSeconds = PROOF_MAX_AGE * 2 + CLOCK_SKEW, max = 100000) { this.ttl = ttlSeconds; this.max = max; this.seen = new Map(); }
  /** Returns false when the jti was already used. */
  check(jti, now) {
    // Entries share one TTL, so insertion order is expiry order.
    for (const [key, exp] of this.seen) { if (exp > now) break; this.seen.delete(key); }
    if (this.seen.has(jti)) return false;
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value);
    this.seen.set(jti, now + this.ttl); return true;
  }
}

/** The proof's payload once its own key signed it, and that key's thumbprint (`jkt`, when expected). */
async function signedProof(proof, jkt) {
  let decoded;
  try { decoded = decodeJws(proof); } catch { fail('invalid_proof', 'DPoP proof is not a compact JWS'); }
  const { header, payload } = decoded;
  if (header.typ !== PROOF_TYP || header.alg !== 'ES256' || !header.jwk) fail('invalid_proof', 'DPoP proof header must have typ dpop+jwt, alg ES256 and jwk');
  let thumbprint;
  try { thumbprint = await jwkThumbprint(header.jwk); } catch { fail('invalid_proof', 'DPoP proof jwk is not a P-256 key'); }
  if (jkt && thumbprint !== jkt) fail('key_mismatch', 'DPoP proof was not signed by the credential key');
  // A jwk with the right members but no point on the curve makes WebCrypto throw; that is a bad
  // proof (401), not a server error.
  let signed = false;
  try { signed = !!await verifyJws(proof, header.jwk); } catch { signed = false; }
  if (!signed) fail('invalid_proof', 'DPoP proof signature does not verify');
  return { payload, thumbprint };
}

/** The proof must be for this request, recent, and for this credential. */
async function checkProofClaims(payload, { method, url, credential, now }) {
  if (payload.htm !== method.toUpperCase()) fail('invalid_proof', 'DPoP proof htm does not match the request method');
  if (payload.htu !== htu(url)) fail('invalid_proof', 'DPoP proof htu does not match the request URL');
  if (!Number.isSafeInteger(payload.iat) || payload.iat > now + CLOCK_SKEW || payload.iat < now - PROOF_MAX_AGE - CLOCK_SKEW) fail('stale_proof', 'DPoP proof iat is outside the allowed window');
  if (typeof payload.jti !== 'string' || payload.jti.length < 8 || payload.jti.length > 128) fail('invalid_proof', 'DPoP proof jti is missing');
  if (credential !== undefined && payload.ath !== await sha256b64u(credential)) fail('invalid_proof', 'DPoP proof ath does not match the credential');
}

/** Check the nonce as `nonce` asks; returns the round trip its check measured, if any. */
async function checkNonce(sent, nonce) {
  if (typeof nonce !== 'function') {
    if (nonce !== undefined && sent !== nonce) fail('use_dpop_nonce', 'DPoP nonce required');
    return undefined;
  }
  const answer = await nonce(sent);
  if (!answer?.ok) fail('use_dpop_nonce', 'DPoP nonce required');
  return Number.isFinite(answer.rtt_ms) ? answer.rtt_ms : undefined;
}

/**
 * Verify a DPoP proof for a request.
 * options: { method, url, credential (compact string; checks ath), jkt (expected thumbprint),
 *            now, nonce (the required value, or a check `value => ({ ok, rtt_ms? })` such as a
 *            stateless timed nonce, done/network_constraints.md §7.1.1), replay (ReplayCache or { check(key, now) → boolean | Promise<boolean> }) }
 * Returns the proof payload (including any device-reported loc, and rtt_ms from a nonce check).
 */
export async function verifyProof(proof, { method, url, credential, jkt, now = Math.floor(Date.now() / 1000), nonce, replay }) {
  const { payload, thumbprint } = await signedProof(proof, jkt);
  await checkProofClaims(payload, { method, url, credential, now });
  const measured = await checkNonce(payload.nonce, nonce);
  // check may be async (a shared cache such as durableReplayCache).
  if (replay && !(await replay.check(`${thumbprint}:${payload.jti}`, now))) fail('replayed_proof', 'DPoP proof was already used');
  // rtt_ms is only ever the verifier's own measurement, never a claim the device put in its proof.
  return { ...payload, jkt: thumbprint, rtt_ms: measured };
}
