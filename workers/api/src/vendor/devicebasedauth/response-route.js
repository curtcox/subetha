import { signJws, b64u } from './jose.js';
import { htu } from './credential.js';
import { checkHop, isIp, requireEgress, requireHops, routeOrError } from './relay-hop.js';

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
export function verifyResponseRoute({ hops, credentials, chal, method, url, audience, account, now = Math.floor(Date.now() / 1000), verifyRelay }) {
  return routeOrError(async () => {
    requireHops(hops, credentials, 'server_route_missing');
    const target = htu(url);
    const records = [];
    for (const [n, jws] of hops.entries()) {
      records.push(await checkHop(jws, credentials[n], n, {
        typ: RESPONSE_HOP_TYP, now, audience, account, verifyRelay,
        // Relays nearer the device forwarded to the next relay, so only the last one names the site.
        forRequest: hop => hop.chal === chal && hop.htm === method && (n < hops.length - 1 || hop.htu === target),
        wellFormed: hop => isIp(hop.upstream) && Number.isSafeInteger(hop.status)
      }));
    }
    // Each relay but the last sent the request on, from inside its egress, to the next relay, which
    // recorded that address as its prev. Hops collected on other paths fail here.
    for (const [n, next] of records.slice(1).entries()) requireEgress(records[n], next.prev);
    return { route: { relays: records.map(r => r.relay), origin: records[0].prev, upstream: records.at(-1).payload.upstream, attested: records.map(r => r.attested) } };
  });
}
