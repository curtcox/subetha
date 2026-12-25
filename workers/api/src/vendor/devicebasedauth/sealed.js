/**
 * Seal a secret to a one-time public key, as a compact JWE (RFC 7516; ECDH-ES with A256GCM, RFC
 * 7518 §4.6), so any JOSE library can open it. The service seals a new API key or enrollment token
 * with it (src/api/change-requests.js), and a phone seals its location samples to the CLI that asked
 * (frontend/js/tools/location.js). Only the holder of the private key opens it.
 */
import { b64u, unb64u } from './jose.js';

const HEADER = { alg: 'ECDH-ES', enc: 'A256GCM' };
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };
const encoder = new TextEncoder();
const uint32 = n => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n].map(b => b & 255));
const join = parts => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
const publicPart = ({ kty, crv, x, y }) => ({ kty, crv, x, y });
const importPublic = jwk => crypto.subtle.importKey('jwk', publicPart(jwk), CURVE, false, []);

/** The content key both sides derive (Concat KDF, one SHA-256 round, no party info). */
async function contentKey(privateKey, publicKey, usage) {
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
  const alg = encoder.encode(HEADER.enc);
  const hashed = await crypto.subtle.digest('SHA-256', join([uint32(1), shared, uint32(alg.length), alg, uint32(0), uint32(0), uint32(256)]));
  return crypto.subtle.importKey('raw', hashed, 'AES-GCM', false, [usage]);
}

/** A one-time key pair to have a secret sealed to: { publicJwk, privateJwk }. */
export async function sealingKey() {
  const pair = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return { publicJwk: publicPart(privateJwk), privateJwk };
}

/** The public key to seal to, checked to be a point on P-256 and to hold no private part. Throws. */
export async function checkSealingKey(jwk) {
  if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') throw new Error('expected a P-256 public JWK');
  if (jwk.d !== undefined) throw new Error('it holds a private key ("d"); send only the public key');
  await importPublic(jwk);
  return publicPart(jwk);
}

/** Seal `text` to a public JWK; a compact JWE. */
export async function sealTo(jwk, text) {
  const once = await crypto.subtle.generateKey(CURVE, true, ['deriveBits']);
  const header = b64u(encoder.encode(JSON.stringify({ ...HEADER, epk: publicPart(await crypto.subtle.exportKey('jwk', once.publicKey)) })));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await contentKey(once.privateKey, await importPublic(jwk), 'encrypt');
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(header) }, key, encoder.encode(text)));
  return [header, '', b64u(iv), b64u(sealed.slice(0, -16)), b64u(sealed.slice(-16))].join('.');
}

/** Open a JWE made by sealTo with the private JWK. Throws when it was not sealed to it or was altered. */
export async function openSealed(privateJwk, jwe) {
  const [header, wrapped, iv, body, tag, extra] = String(jwe).split('.');
  const { alg, enc, epk } = JSON.parse(new TextDecoder().decode(unb64u(header)));
  if (alg !== HEADER.alg || enc !== HEADER.enc || wrapped !== '' || !tag || extra !== undefined) throw new Error('Not a secret sealed with ECDH-ES and A256GCM');
  const mine = await crypto.subtle.importKey('jwk', privateJwk, CURVE, false, ['deriveBits']);
  const key = await contentKey(mine, await importPublic(epk), 'decrypt');
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(iv), additionalData: encoder.encode(header) }, key, join([unb64u(body), unb64u(tag)])));
}
