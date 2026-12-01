/**
 * JWTs from other issuers (STATUS B17, VX5/VX14): verify ES256 or RS256 tokens against a JWKS, and
 * sign them for DBA's workload issuer and for tests. Device credentials stay ES256-only (jose.js);
 * this module exists because GitHub Actions, Google and Entra sign with RS256, and Entra trusts
 * only RS256 federated issuers.
 */
import { b64u, decodeJws } from './jose.js';

const encoder = new TextEncoder();
const ALGS = {
  ES256: { import: { name: 'ECDSA', namedCurve: 'P-256' }, sign: { name: 'ECDSA', hash: 'SHA-256' }, kty: 'EC' },
  RS256: { import: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, sign: { name: 'RSASSA-PKCS1-v1_5' }, kty: 'RSA' }
};
export const JWT_ALGS = Object.freeze(Object.keys(ALGS));

/** The public members of an EC P-256 or RSA JWK, in a fixed order, with kid/alg/use when given. */
export function publicKeyJwk(jwk) {
  if (jwk?.kty === 'EC' && jwk.crv === 'P-256' && typeof jwk.x === 'string' && typeof jwk.y === 'string') return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
  if (jwk?.kty === 'RSA' && typeof jwk.n === 'string' && typeof jwk.e === 'string') return { kty: 'RSA', n: jwk.n, e: jwk.e };
  throw new Error('expected an EC P-256 or RSA public JWK');
}

/** Import a JWK for `alg` (ES256 or RS256), for signing when it has `d`. */
export async function importAlgJwk(jwk, alg) {
  const spec = ALGS[alg];
  if (!spec || jwk?.kty !== spec.kty) throw new Error(`key does not fit ${alg}`);
  const usage = jwk.d ? 'sign' : 'verify';
  const { kid: _kid, alg: _alg, use: _use, key_ops: _ops, ext: _ext, ...material } = jwk;
  return crypto.subtle.importKey('jwk', usage === 'sign' ? material : publicKeyJwk(material), spec.import, false, [usage]);
}

/**
 * Sign a compact JWS with ES256 or RS256. `header` must name `alg`; `key` is a private CryptoKey
 * of that algorithm.
 */
export async function signJwt(header, payload, key) {
  const spec = ALGS[header?.alg];
  if (!spec) throw new Error('alg must be ES256 or RS256');
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  return `${input}.${b64u(new Uint8Array(await crypto.subtle.sign(spec.sign, key, encoder.encode(input))))}`;
}

const keyCache = new WeakMap();
async function keyFor(jwk, alg) {
  let byAlg = keyCache.get(jwk);
  if (!byAlg) { byAlg = new Map(); keyCache.set(jwk, byAlg); }
  if (!byAlg.has(alg)) byAlg.set(alg, importAlgJwk(jwk, alg));
  return byAlg.get(alg);
}

/**
 * Verify a JWT against a JWKS and check its standard claims. Returns { header, payload } or throws
 * an Error whose message is a short code (`invalid_format`, `bad_alg`, `unknown_key`,
 * `bad_signature`, `wrong_issuer`, `wrong_audience`, `expired`, `not_yet_valid`, `no_expiry`,
 * `too_long`).
 * @param {string} jwt compact JWS
 * @param {{keys: object[]}} jwks the issuer's keys
 * @param {{ issuer?: string, audience?: string|string[], algs?: string[], now?: number, skew?: number, maxLifetime?: number, typ?: string, requireExp?: boolean }} options
 *   `now` in seconds; `audience` passes when any listed value is in the token's `aud`;
 *   `requireExp: false` accepts a token without `exp` (Security Event Tokens have none).
 */
export async function verifyJwt(jwt, jwks, { issuer, audience, algs = JWT_ALGS, now = Math.floor(Date.now() / 1000), skew = 60, maxLifetime, typ, requireExp = true } = {}) {
  let decoded;
  try { decoded = decodeJws(jwt, 16384); } catch { throw new Error('invalid_format'); }
  const { header, payload, signature, signingInput } = decoded;
  if (!algs.includes(header.alg) || !ALGS[header.alg]) throw new Error('bad_alg');
  if (typ !== undefined && header.typ !== typ) throw new Error('bad_typ');
  const candidates = (jwks?.keys || []).filter(k => k && k.kty === ALGS[header.alg].kty && (header.kid === undefined || k.kid === header.kid) && (k.alg === undefined || k.alg === header.alg) && (k.use === undefined || k.use === 'sig'));
  if (!candidates.length) throw new Error('unknown_key');
  let ok = false;
  for (const jwk of candidates) {
    let key;
    try { key = await keyFor(jwk, header.alg); } catch { continue; }
    if (await crypto.subtle.verify(ALGS[header.alg].sign, key, signature, encoder.encode(signingInput))) { ok = true; break; }
  }
  if (!ok) throw new Error('bad_signature');
  if (issuer !== undefined && payload.iss !== issuer) throw new Error('wrong_issuer');
  if (audience !== undefined) {
    const wanted = Array.isArray(audience) ? audience : [audience];
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.some(a => wanted.includes(a))) throw new Error('wrong_audience');
  }
  if (!Number.isFinite(payload.exp)) { if (requireExp) throw new Error('no_expiry'); }
  else if (payload.exp + skew < now) throw new Error('expired');
  if (Number.isFinite(payload.nbf) && payload.nbf - skew > now) throw new Error('not_yet_valid');
  if (Number.isFinite(payload.iat) && payload.iat - skew > now) throw new Error('not_yet_valid');
  if (maxLifetime !== undefined && payload.exp - (Number.isFinite(payload.iat) ? payload.iat : now) > maxLifetime) throw new Error('too_long');
  return { header, payload };
}
