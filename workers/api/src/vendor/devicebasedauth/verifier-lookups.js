/**
 * What a verifier looks up to evaluate grants that name something outside themselves: DNS names,
 * named lists, roles, relay hops and timed round trips. Used by createVerifier (verifier.js).
 */
import { createRttChallenger, rttChallengeNeeded } from './rtt.js';
import { createDohResolver, grantDnsNames } from './dns.js';
import { createAddressListResolver, grantAddressLists } from './address-lists.js';
import { ROLE_ID, createRoleResolver, grantRoles, roleUri } from './roles.js';
import { createAreaListResolver, createHoursListResolver, grantNamedLists } from './named-lists.js';
import { routeFromHeaders, verifyRoute } from './route.js';

const RTT_REUSE_MAX = 10_000;

/** { lookUp(payload), readRole(id, credential) }, with the resolvers createVerifier's options name. */
export function createLookups({ issuer, fetcher, clock, jwks, options }) {
  const dns = !options.dns ? null : typeof options.dns.resolveAll === 'function' ? options.dns
    : createDohResolver({ fetch: fetcher, now: clock, ...(options.dns === true ? {} : options.dns) });
  // Named lists are fetched (signed by the issuer) unless turned off; then they match nothing.
  const listResolver = (option, create) => option === false ? null : typeof option?.resolveAll === 'function' ? option
    : create({ issuer, fetch: fetcher, now: clock, jwks, ...(typeof option === 'object' ? option : {}) });
  const roles = listResolver(options.roles, createRoleResolver);
  // Each kind of name: where evaluateGrants reads its answers, who answers, and the names in a credential.
  const kinds = [
    ['dns', dns, payload => grantDnsNames(payload.grants)],
    ['address_lists', listResolver(options.addressLists, createAddressListResolver), payload => grantAddressLists(payload.grants)],
    ['area_lists', listResolver(options.areaLists, createAreaListResolver), payload => grantNamedLists(payload.grants, 'area')],
    ['hours_lists', listResolver(options.hoursLists, createHoursListResolver), payload => grantNamedLists(payload.grants, 'hours')],
    ['roles', roles, grantRoles]
  ].filter(([, resolver]) => resolver);

  /** The named lists and DNS answers a credential's grants need. */
  async function lookUp(payload) {
    const answers = await Promise.all(kinds.map(async ([key, resolver, namesIn]) => {
      const names = namesIn(payload);
      return [key, names.length ? await resolver.resolveAll(names) : null];
    }));
    return Object.fromEntries(answers.filter(([, answer]) => answer));
  }

  /**
   * The devices holding a role (spec/roles.md): { max_members, members: ['dk_…'], ver }, or null when
   * it cannot be read. `credential` is any verified credential payload from this issuer.
   */
  async function readRole(id, credential) {
    const uri = ROLE_ID.test(id) && roles ? roleUri(credential, id) : null;
    const copy = uri ? (await roles.resolveAll([{ id, uri }]))[id] : null;
    return copy && copy !== 'unavailable' ? copy : null;
  }
  return { lookUp, readRole };
}

/**
 * Relay hops (net.client.route, spec/relays.md): checked only when a grant asks for a route and
 * the request carries DBA-Route; relay credentials are verified like any credential, for the
 * issuer's own audience (relayAudience, default devicebasedauth.org). { route } or { route_error }.
 */
export async function checkRoute(auth, request, { peer, audience, now, verify, relayAudience = 'devicebasedauth.org' }) {
  if (auth.kind !== 'device' || !auth.payload.grants?.some(g => g?.net?.client?.route || g?.net?.client?.addresses?.of === 'origin')) return {};
  const carried = routeFromHeaders(request.headers);
  if (!carried) return {};
  return verifyRoute({ ...carried, proof: request.headers.get('DPoP'), peer, audience, account: auth.payload.acct, now, verifyRelay: async jws => (await verify(jws, { aud: relayAudience })).payload });
}

/** Decisions with the device's round trip measured by a timed DPoP nonce (net.client.latency). */
export function createTiming(option, clock) {
  const rtt = createRttChallenger(option);
  // Passing measurements a grant's reuse_s lets us remember: "jkt peer" -> { rtt_ms, until }.
  const reuse = new Map();

  function recall(key, now) {
    const remembered = reuse.get(key);
    if (!remembered) return null;
    if (remembered.until <= now) { reuse.delete(key); return null; }
    return { rtt_ms: remembered.rtt_ms, samples: Infinity };
  }
  function remember(key, rttMs, until) {
    if (reuse.size >= RTT_REUSE_MAX) reuse.delete(reuse.keys().next().value);
    reuse.set(key, { rtt_ms: rttMs, until });
  }

  /**
   * `decide(network)` with the measured rtt_ms added to `network`; when only the measurement is
   * missing, a 401 with the nonce that takes the next one.
   */
  return async function decideTimed(auth, network, decide) {
    const bind = { jkt: auth.payload.cnf.jkt, peer: network.ip };
    const key = `${bind.jkt} ${bind.peer ?? ''}`; const now = clock();
    const remembered = recall(key, now);
    const sampled = await rtt.check(auth.proof?.nonce, bind);
    const measured = sampled ?? remembered;
    const result = decide(measured && network.rtt_ms === undefined ? { ...network, rtt_ms: measured.rtt_ms } : null);
    // A remembered measurement (samples Infinity) is neither remembered again nor continued.
    const fresh = Number.isFinite(measured?.samples) ? measured : null;
    if (result.allow) {
      const seconds = result.grant?.net?.client?.latency?.reuse_s ?? 0;
      if (fresh && seconds > 0) remember(key, fresh.rtt_ms, now + seconds);
      return result;
    }
    const needed = rttChallengeNeeded(auth.payload.grants, result.reasons, fresh);
    if (!needed) return result;
    const nonce = await rtt.issue({ ...bind, samples: fresh?.samples ?? 0, best_ms: measured?.rtt_ms });
    return { ...result, status: 401, code: 'use_dpop_nonce', dpop_nonce: nonce, rtt: needed, headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce", algs="ES256"', 'DPoP-Nonce': nonce } };
  };
}
