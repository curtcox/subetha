import { decodeJws, jwkThumbprint, verifyJws } from './jose.js';
import { ipInCidr, parseIp } from './ip.js';
import { evaluateGrants } from './grants.js';
import { NET_LIMITS } from './net.js';

/**
 * What request hops (route.js) and response hops (response-route.js) have in common: each is
 * signed by a relay and checked against that relay's own credential (spec/relays.md).
 */
export const RELAY_ACTION = 'dba:relay:forward';
/** A hop's iat may differ from the verifier's clock by at most this many seconds. */
export const HOP_SKEW_S = 60;
const HOP_MAX_LENGTH = 4096;
const CREDENTIAL_MAX_LENGTH = 16384;

class RouteRefusal extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** Refuse the route with `code` unless `ok`. */
export function must(ok, code) { if (!ok) throw new RouteRefusal(code); }

/** What `check` returns, or { route_error } when it refused the route. */
export async function routeOrError(check) {
  try { return await check(); } catch (error) {
    if (error instanceof RouteRefusal) return { route_error: error.code };
    throw error;
  }
}

async function orRefuse(code, attempt) {
  try { return await attempt(); } catch { throw new RouteRefusal(code); }
}

/** The hops are there (`missing` when not), few enough, and each has a credential. */
export function requireHops(hops, credentials, missing) {
  must(Array.isArray(hops) && hops.length, missing);
  must(hops.length <= NET_LIMITS.maxHops, 'hop_count');
  must(Array.isArray(credentials) && credentials.length === hops.length, 'relay_credential_missing');
}

export const isIp = value => typeof value === 'string' && Boolean(parseIp(value));

/** The relay a hop names: its credential verified, of `account`, and holding the hop's key. */
async function relayOf(jws, header, credential, { account, verifyRelay }) {
  must(typeof credential === 'string' && credential.length <= CREDENTIAL_MAX_LENGTH, 'relay_credential_invalid');
  const relay = await orRefuse('relay_credential_invalid', () => verifyRelay(credential));
  const jkt = await orRefuse('hop_malformed', () => jwkThumbprint(header.jwk));
  must(typeof account === 'string' && relay?.acct === account, 'relay_other_account');
  must(jkt === relay?.cnf?.jkt, 'hop_key_mismatch');
  must(await verifyJws(jws, header.jwk, HOP_MAX_LENGTH), 'hop_signature');
  return relay;
}

/**
 * Check hop number `n`. `forRequest(payload)`: is it about this exchange? `wellFormed(payload)`:
 * are the claims this kind of hop adds usable? Returns { payload, relay, prev, egress, attested }.
 */
export async function checkHop(jws, credential, n, { typ, now, audience, account, verifyRelay, forRequest, wellFormed = () => true }) {
  const { header, payload } = await orRefuse('hop_malformed', () => decodeJws(jws, HOP_MAX_LENGTH));
  must(header.typ === typ && header.alg === 'ES256' && header.jwk && typeof header.jwk === 'object', 'hop_malformed');
  const relay = await relayOf(jws, header, credential, { account, verifyRelay });
  must(payload.relay === relay.sub && payload.rcid === relay.jti, 'hop_relay_mismatch');
  must(payload.n === n, 'hop_order');
  must(Number.isSafeInteger(payload.iat) && Math.abs(payload.iat - now) <= HOP_SKEW_S, 'hop_stale');
  must(forRequest(payload), 'hop_not_for_request');
  must(isIp(payload.prev) && wellFormed(payload), 'hop_malformed');
  const attestation = relay.device?.attestation;
  must(evaluateGrants(relay.grants, { now, action: RELAY_ACTION, resource: audience, online: false, location: { network: { ip: payload.prev } }, attestation }).allow, 'relay_not_allowed');
  const egress = relay.device?.relay?.egress;
  must(Array.isArray(egress) && egress.length, 'relay_no_egress');
  return { payload, relay: relay.sub, prev: payload.prev, egress, attested: Boolean(attestation) };
}

/** The relay of `hop` sent from inside its egress, as the address that heard it shows. */
export const requireEgress = (hop, sentFrom) => must(hop.egress.some(cidr => ipInCidr(sentFrom, cidr)), 'egress_mismatch');
