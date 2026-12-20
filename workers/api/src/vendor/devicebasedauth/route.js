import { decodeJws, verifyJws, signJws, jwkThumbprint, sha256b64u } from './jose.js';
import { parseIp, ipInCidr } from './ip.js';
import { evaluateGrants } from './grants.js';
import { NET_LIMITS } from './net.js';

/**
 * Signed relay hops (spec/relays.md, done/network_constraints.md §6, task B10 N5). Each relay that
 * forwards a device's request adds a `dba-hop+jwt` signed with its own device key, and its own
 * DBA credential, in the DBA-Route and DBA-Route-Credentials headers. verifyRoute checks them
 * and gives the evaluator `context.route` ({ relays, origin, attested }) or `context.route_error`.
 */
export const HOP_TYP = 'dba-hop+jwt';
export const RELAY_ACTION = 'dba:relay:forward';
/** A hop's iat may differ from the verifier's clock by at most this many seconds. */
export const HOP_SKEW_S = 60;
const HOP_MAX_LENGTH = 4096;
const CREDENTIAL_MAX_LENGTH = 16384;

/** The hops and relay credentials a request carries (comma-separated JWS), or null without DBA-Route. */
export function routeFromHeaders(headers) {
  const get = name => (typeof headers?.get === 'function' ? headers.get(name) : headers?.[name] ?? headers?.[name.toLowerCase()]) || '';
  const route = get('DBA-Route').trim();
  if (!route) return null;
  const split = value => value.split(',').map(s => s.trim()).filter(Boolean);
  return { hops: split(route), credentials: split(get('DBA-Route-Credentials')) };
}

/**
 * Sign one hop as a relay (the `dba relay` command, an inline gateway, or a tunnel's hop
 * endpoint). `proof` is the device's DPoP proof for the request; `prev` the address the relay
 * received it from; `n` its position (0 next to the device).
 */
export async function signHop({ privateKey, publicJwk, relay, rcid, prev, proof, ath, n, now = Math.floor(Date.now() / 1000), jti }) {
  // `ath` instead of `proof`: a tunnel's hop endpoint gets only the proof's hash from the device.
  return signJws({ typ: HOP_TYP, jwk: publicJwk }, { relay, rcid, prev, ath: ath ?? await sha256b64u(proof), n, iat: now, jti: jti ?? crypto.randomUUID() }, privateKey);
}

/**
 * Check a request's hops (§6.3). `verifyRelay(credential)` verifies a relay's DBA credential
 * (signature, expiry, status; audience devicebasedauth.org) and returns its payload, or throws.
 * `proof` is the device's DPoP proof, `peer` the address this verifier saw the request come from,
 * `audience` the site deciding, `account` the device credential's account: relays belong to the
 * same account (done/network_constraints.md §14). Returns { route } or { route_error }; never
 * throws for bad input.
 */
export async function verifyRoute({ hops, credentials, proof, peer, audience, account, now = Math.floor(Date.now() / 1000), verifyRelay }) {
  const fail = code => ({ route_error: code });
  if (!Array.isArray(hops) || !hops.length) return fail('route_missing');
  if (hops.length > NET_LIMITS.maxHops) return fail('hop_count');
  if (!Array.isArray(credentials) || credentials.length !== hops.length) return fail('relay_credential_missing');
  if (typeof proof !== 'string' || !proof) return fail('proof_required');
  if (typeof peer !== 'string' || !parseIp(peer)) return fail('peer_unknown');
  const ath = await sha256b64u(proof);
  const records = [];
  for (let i = 0; i < hops.length; i++) {
    let hop;
    try { hop = decodeJws(hops[i], HOP_MAX_LENGTH); } catch { return fail('hop_malformed'); }
    const { header, payload } = hop;
    if (header.typ !== HOP_TYP || header.alg !== 'ES256' || !header.jwk || typeof header.jwk !== 'object') return fail('hop_malformed');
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
    if (payload.ath !== ath) return fail('hop_not_for_request');
    if (typeof payload.prev !== 'string' || !parseIp(payload.prev)) return fail('hop_malformed');
    const allowed = evaluateGrants(relay.grants, { now, action: RELAY_ACTION, resource: audience, online: false, location: { network: { ip: payload.prev } }, attestation: relay.device?.attestation });
    if (!allowed.allow) return fail('relay_not_allowed');
    const egress = relay.device?.relay?.egress;
    if (!Array.isArray(egress) || !egress.length) return fail('relay_no_egress');
    records.push({ relay: relay.sub, prev: payload.prev, egress, attested: Boolean(relay.device?.attestation) });
  }
  // Each relay sends from inside its egress: to the next relay (whose hop recorded it as prev),
  // and the last one to this verifier. Hops fetched once and replayed from elsewhere fail here.
  for (let i = 0; i < records.length; i++) {
    const sentFrom = i + 1 < records.length ? records[i + 1].prev : peer;
    if (!records[i].egress.some(cidr => ipInCidr(sentFrom, cidr))) return fail('egress_mismatch');
  }
  return { route: { relays: records.map(r => r.relay), origin: records[0].prev, attested: records.map(r => r.attested) } };
}
