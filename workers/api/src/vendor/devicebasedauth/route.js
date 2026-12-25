import { signJws, sha256b64u } from './jose.js';
import { checkHop, isIp, must, requireEgress, requireHops, routeOrError } from './relay-hop.js';

export { HOP_SKEW_S, RELAY_ACTION } from './relay-hop.js';

/**
 * Signed relay hops (spec/relays.md, done/network_constraints.md §6, task B10 N5). Each relay that
 * forwards a device's request adds a `dba-hop+jwt` signed with its own device key, and its own
 * DBA credential, in the DBA-Route and DBA-Route-Credentials headers. verifyRoute checks them
 * and gives the evaluator `context.route` ({ relays, origin, attested }) or `context.route_error`.
 */
export const HOP_TYP = 'dba-hop+jwt';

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
export function verifyRoute({ hops, credentials, proof, peer, audience, account, now = Math.floor(Date.now() / 1000), verifyRelay }) {
  return routeOrError(async () => {
    requireHops(hops, credentials, 'route_missing');
    must(typeof proof === 'string' && proof, 'proof_required');
    must(isIp(peer), 'peer_unknown');
    const ath = await sha256b64u(proof);
    const records = [];
    for (const [n, jws] of hops.entries()) records.push(await checkHop(jws, credentials[n], n, { typ: HOP_TYP, now, audience, account, verifyRelay, forRequest: hop => hop.ath === ath }));
    // Each relay sends from inside its egress: to the next relay (whose hop recorded it as prev),
    // and the last one to this verifier. Hops fetched once and replayed from elsewhere fail here.
    for (const [n, record] of records.entries()) requireEgress(record, records[n + 1]?.prev ?? peer);
    return { route: { relays: records.map(r => r.relay), origin: records[0].prev, attested: records.map(r => r.attested) } };
  });
}
