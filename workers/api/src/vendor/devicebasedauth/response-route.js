import { decodeJws, verifyJws, signJws, jwkThumbprint, b64u } from './jose.js';
import { parseIp, ipInCidr } from './ip.js';
import { evaluateGrants } from './grants.js';
import { NET_LIMITS } from './net.js';
import { htu } from './credential.js';
import { RELAY_ACTION, HOP_SKEW_S } from './route.js';

/**
 * Response hops for `net.server.route` (done/server_routes.md, spec/relays.md §2a). A device that
 * may only talk to a site through its owner's relays sends `DBA-Route-Challenge`; each inline
 * relay that forwards the exchange signs a `dba-rhop+jwt` over the challenge, the request's method
 * and URL, the address it heard the request from (`prev`) and the address it connected to
 * (`upstream`; for the last relay, the site, after its TLS check). A relay learns its position
 * from `DBA-Route-Depth`, which each one passes on plus one. They come back in
 * `DBA-Route-Response` (hop 0 nearest the device) with the relays' credentials in
 * `DBA-Route-Response-Credentials`. These rules bind the device only: verifiers ignore them.
 */
export const RESPONSE_HOP_TYP = 'dba-rhop+jwt';
export const ROUTE_CHALLENGE_HEADER = 'DBA-Route-Challenge';
export const ROUTE_RESPONSE_HEADER = 'DBA-Route-Response';
export const ROUTE_RESPONSE_CREDENTIALS_HEADER = 'DBA-Route-Response-Credentials';
export const ROUTE_DEPTH_HEADER = 'DBA-Route-Depth';
const CHALLENGE = /^[A-Za-z0-9_-]{22,86}$/;
const HOP_MAX_LENGTH = 4096;
const CREDENTIAL_MAX_LENGTH = 16384;

/** A fresh route challenge (32 random bytes, base64url). */
export function newRouteChallenge() { return b64u(crypto.getRandomValues(new Uint8Array(32))); }

/** The route challenge a request carries, or null when it carries none (or a malformed one). */
export function routeChallengeOf(headers) {
  const value = (typeof headers?.get === 'function' ? headers.get(ROUTE_CHALLENGE_HEADER) : headers?.[ROUTE_CHALLENGE_HEADER.toLowerCase()]) ?? '';
  const chal = String(value).trim();
  return CHALLENGE.test(chal) ? chal : null;
}

/** The response hops and relay credentials a response carries, or null without DBA-Route-Response. */
export function responseRouteFromHeaders(headers) {
  const get = name => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name] ?? headers?.[name.toLowerCase()]) || '';
  const hops = get(ROUTE_RESPONSE_HEADER).trim();
  if (!hops) return null;
  const split = value => value.split(',').map(s => s.trim()).filter(Boolean);
  return { hops: split(hops), credentials: split(get(ROUTE_RESPONSE_CREDENTIALS_HEADER)) };
}

/**
 * Sign one response hop as a relay. `url` is the URL the relay forwarded to (the site's), `prev`
 * the address it received the request from, `upstream` the address it connected to, `n` its
 * position on the request's way (0 next to the device), `status` the response status passed back.
 */
export async function signResponseHop({ privateKey, publicJwk, relay, rcid, n, chal, method, url, prev, upstream, status, now = Math.floor(Date.now() / 1000), jti }) {
  return signJws({ typ: RESPONSE_HOP_TYP, jwk: publicJwk }, { relay, rcid, n, chal, htm: method, htu: htu(url), prev, upstream, status, iat: now, jti: jti ?? crypto.randomUUID() }, privateKey);
}

/**
 * For a device: check the response hops of an exchange it sent with challenge `chal` as `method`
 * `url`. `verifyRelay(credential)` verifies a relay credential (signature, expiry, status;
 * audience devicebasedauth.org) and returns its payload, or throws. `account` is the device's own
 * account (relays are the same account's), `audience` the site. Returns { route: { relays,
 * origin, upstream, attested } } for the evaluator's route checks, or { route_error }; never
 * throws for bad input.
 */
export async function verifyResponseRoute({ hops, credentials, chal, method, url, audience, account, now = Math.floor(Date.now() / 1000), verifyRelay }) {
  const fail = code => ({ route_error: code });
  if (!Array.isArray(hops) || !hops.length) return fail('server_route_missing');
  if (hops.length > NET_LIMITS.maxHops) return fail('hop_count');
  if (!Array.isArray(credentials) || credentials.length !== hops.length) return fail('relay_credential_missing');
  const target = htu(url);
  const records = [];
  for (let i = 0; i < hops.length; i++) {
    let decoded;
    try { decoded = decodeJws(hops[i], HOP_MAX_LENGTH); } catch { return fail('hop_malformed'); }
    const { header, payload } = decoded;
    if (header.typ !== RESPONSE_HOP_TYP || header.alg !== 'ES256' || !header.jwk || typeof header.jwk !== 'object') return fail('hop_malformed');
    if (typeof credentials[i] !== 'string' || credentials[i].length > CREDENTIAL_MAX_LENGTH) return fail('relay_credential_invalid');
    let relay;
    try { relay = await verifyRelay(credentials[i]); } catch { return fail('relay_credential_invalid'); }
    let jkt;
    try { jkt = await jwkThumbprint(header.jwk); } catch { return fail('hop_malformed'); }
    if (typeof account !== 'string' || relay?.acct !== account) return fail('relay_other_account');
    if (jkt !== relay?.cnf?.jkt) return fail('hop_key_mismatch');
    if (!await verifyJws(hops[i], header.jwk, HOP_MAX_LENGTH)) return fail('hop_signature');
    if (payload.relay !== relay.sub || payload.rcid !== relay.jti) return fail('hop_relay_mismatch');
    if (payload.n !== i) return fail('hop_order');
    if (!Number.isSafeInteger(payload.iat) || Math.abs(payload.iat - now) > HOP_SKEW_S) return fail('hop_stale');
    // Relays nearer the device forwarded to the next relay, so only the last one names the site.
    if (payload.chal !== chal || payload.htm !== method || (i === hops.length - 1 && payload.htu !== target)) return fail('hop_not_for_request');
    if (typeof payload.prev !== 'string' || !parseIp(payload.prev) || typeof payload.upstream !== 'string' || !parseIp(payload.upstream) || !Number.isSafeInteger(payload.status)) return fail('hop_malformed');
    const allowed = evaluateGrants(relay.grants, { now, action: RELAY_ACTION, resource: audience, online: false, location: { network: { ip: payload.prev } }, attestation: relay.device?.attestation });
    if (!allowed.allow) return fail('relay_not_allowed');
    const egress = relay.device?.relay?.egress;
    if (!Array.isArray(egress) || !egress.length) return fail('relay_no_egress');
    records.push({ relay: relay.sub, prev: payload.prev, upstream: payload.upstream, egress, attested: Boolean(relay.device?.attestation) });
  }
  // Each relay but the last sent the request on, from inside its egress, to the next relay, which
  // recorded that address as its prev. Hops collected on other paths fail here.
  for (let i = 0; i + 1 < records.length; i++) {
    if (!records[i].egress.some(cidr => ipInCidr(records[i + 1].prev, cidr))) return fail('egress_mismatch');
  }
  const last = records.at(-1);
  return { route: { relays: records.map(r => r.relay), origin: records[0].prev, upstream: last.upstream, attested: records.map(r => r.attested) } };
}
