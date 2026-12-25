/**
 * Chrome Device Bound Session Credentials (DBSC) helpers (task B16 GO11 §15.1;
 * todo/google_integration.md §15.1; W3C DBSC / Chrome 146+).
 *
 * Shared via `@devicebasedauth/verify` so every site issuing short-lived cookies from
 * "Sign in with devicebasedauth.org" (hashbin, cronly, subetha, third-party audiences) uses one
 * implementation:
 * - `dbscRegistrationHeader`: `Secure-Session-Registration` response header on sign-in
 * - `dbscChallengeHeader`: `Secure-Session-Challenge` header on HTTP 403 refresh challenges
 * - `verifyDbscProof`: verify `Sec-Session-Response` (`typ: "dbsc+jwt"`, ES256/RS256) on
 *   registration (extracting `header.jwk`) and on refresh (pinned to the registered public key)
 * - `dbscSessionConfig` / `dbscClearSessionConfig`: W3C DBSC Session Instructions JSON
 *
 * Browsers without DBSC ignore `Secure-Session-Registration` and keep standard cookies.
 */
import { decodeJws, sha256b64u } from './jose.js';
import { verifyJwt, publicKeyJwk } from './jwt.js';

export const DBSC_TYP = 'dbsc+jwt';
export const DBSC_ALGS = Object.freeze(['ES256', 'RS256']);
const TOKEN_CHAR = /^[A-Za-z0-9._~+/=-]{1,512}$/;
const SKEW_S = 300;

function sfString(value, name) {
  const s = String(value ?? '');
  if (!s || /["\\\r\n]/.test(s)) throw new Error(`${name} contains characters forbidden in a Structured Field string`);
  return `"${s}"`;
}

/**
 * RFC 7638 JWK thumbprint (SHA-256, base64url) supporting both P-256 EC and RSA public JWKs
 * (DBSC browsers may generate ES256 or RS256 hardware-backed keys).
 */
export async function dbscKeyThumbprint(jwk) {
  const pub = publicKeyJwk(jwk);
  if (pub.kty === 'EC') return sha256b64u(JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y }));
  if (pub.kty === 'RSA') return sha256b64u(JSON.stringify({ e: pub.e, kty: pub.kty, n: pub.n }));
  throw new Error(`unsupported DBSC key type ${pub.kty}`);
}

/**
 * Build the `Secure-Session-Registration` response header sent when establishing a DBA browser
 * session (e.g. `(ES256 RS256);path="/auth/dbsc/register";challenge="..."`).
 */
export function dbscRegistrationHeader({ path, challenge, authorization, algs = DBSC_ALGS }) {
  if (!Array.isArray(algs) || !algs.length || algs.some(a => !DBSC_ALGS.includes(a))) {
    throw new Error(`algs must be a subset of ${DBSC_ALGS.join(', ')}`);
  }
  if (typeof path !== 'string' || !path.startsWith('/')) throw new Error('path must start with /');
  if (typeof challenge !== 'string' || !TOKEN_CHAR.test(challenge)) throw new Error('challenge must be a non-empty token string');
  const parts = [`(${algs.join(' ')})`, `path=${sfString(path, 'path')}`, `challenge=${sfString(challenge, 'challenge')}`];
  if (authorization !== undefined && authorization !== null && authorization !== '') {
    parts.push(`authorization=${sfString(authorization, 'authorization')}`);
  }
  return parts.join(';');
}

/**
 * Build the `Secure-Session-Challenge` response header sent with HTTP 403 when a refresh proof
 * needs a fresh server challenge (e.g. `"<challenge>";id="<sessionId>"`).
 */
export function dbscChallengeHeader({ challenge, sessionId }) {
  if (typeof challenge !== 'string' || !TOKEN_CHAR.test(challenge)) throw new Error('challenge must be a non-empty token string');
  if (typeof sessionId !== 'string' || !TOKEN_CHAR.test(sessionId)) throw new Error('sessionId must be a non-empty token string');
  return `${sfString(challenge, 'challenge')};id=${sfString(sessionId, 'sessionId')}`;
}

const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** The key a proof must be signed by: the registered one on refresh, the header's own on registration. */
function proofKey(header, registered) {
  try { return publicKeyJwk(registered || header.jwk); } catch { return refuse('invalid_dbsc_key', 'Missing or invalid DBSC public JWK'); }
}

/** Check the proof's signature, type and audience, giving every failure a code. */
async function checkProofJwt(jwt, { header, key, algs, now, expectedAud }) {
  const jwks = { keys: [{ ...key, ...(header.kid ? { kid: header.kid } : {}), alg: header.alg, use: 'sig' }] };
  try {
    await verifyJwt(jwt, jwks, { algs, typ: DBSC_TYP, now, skew: SKEW_S, requireExp: false, ...(expectedAud !== undefined ? { audience: expectedAud } : {}) });
  } catch (err) {
    const code = err.code || (/^[a-z0-9_]+$/.test(err.message || '') ? err.message : 'invalid_dbsc_proof');
    refuse(code, `DBSC proof verification failed (${err.code || err.message})`);
  }
}

/**
 * Verify a browser's `Sec-Session-Response` DBSC proof JWT (`typ: "dbsc+jwt"`).
 * - On registration (`publicKey` omitted): reads `header.jwk`, verifies the self-signed proof,
 *   and returns `{ jwk, jkt, header, payload }`.
 * - On refresh (`publicKey` provided): verifies strictly against the registered `publicKey`
 *   (ignoring any `header.jwk`), ensuring only the bound TPM/hardware key can refresh cookies.
 */
export async function verifyDbscProof(jwt, { expectedChallenge, expectedAud, publicKey, algs = DBSC_ALGS, now = Math.floor(Date.now() / 1000) } = {}) {
  if (typeof expectedChallenge !== 'string' || !expectedChallenge) throw new Error('expectedChallenge is required');
  let decoded;
  try { decoded = decodeJws(jwt, 16_384); } catch { refuse('invalid_dbsc_proof', 'Invalid DBSC proof format'); }
  const { header, payload } = decoded;
  if (header.typ !== DBSC_TYP) refuse('invalid_dbsc_typ', `Expected typ ${DBSC_TYP}`);
  if (!algs.includes(header.alg)) refuse('invalid_dbsc_alg', `Unsupported DBSC alg ${header.alg}`);
  const jwk = proofKey(header, publicKey);
  await checkProofJwt(jwt, { header, key: jwk, algs, now, expectedAud });
  if (payload.jti !== expectedChallenge) refuse('dbsc_challenge_mismatch', 'DBSC challenge mismatch');
  if (typeof payload.iat !== 'number' || Math.abs(payload.iat - now) > SKEW_S) refuse('dbsc_iat_out_of_range', 'DBSC proof iat outside allowed skew');
  return { jwk, jkt: await dbscKeyThumbprint(jwk), header, payload };
}

/** Build the W3C DBSC Session Instructions JSON returned by registration and refresh endpoints. */
export function dbscSessionConfig({ sessionId, refreshUrl, origin, scopePaths = ['/'], cookieName, cookieAttributes = 'Secure; HttpOnly; SameSite=Lax', includeSite = false }) {
  if (typeof sessionId !== 'string' || !TOKEN_CHAR.test(sessionId)) throw new Error('sessionId is invalid');
  if (typeof refreshUrl !== 'string' || !refreshUrl) throw new Error('refreshUrl is required');
  const parsedOrigin = new URL(origin);
  if (typeof cookieName !== 'string' || !cookieName) throw new Error('cookieName is required');
  return {
    session_identifier: sessionId,
    refresh_url: refreshUrl,
    scope: {
      origin: parsedOrigin.origin,
      include_site: Boolean(includeSite),
      scope_specification: scopePaths.map(path => ({ type: 'include', domain: parsedOrigin.hostname, path }))
    },
    credentials: [{ type: 'cookie', name: cookieName, attributes: cookieAttributes }]
  };
}

/** Build the W3C DBSC session termination payload (`continue: false`) for logout or revocation. */
export function dbscClearSessionConfig(sessionId) {
  if (typeof sessionId !== 'string' || !TOKEN_CHAR.test(sessionId)) throw new Error('sessionId is invalid');
  return { session_identifier: sessionId, continue: false };
}
