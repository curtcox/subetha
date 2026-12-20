import { signJws, verifyJws, decodeJws, b64u } from './jose.js';
import { htu } from './credential.js';
import { checkNetClient } from './net.js';

/**
 * The server direction of `net` (done/network_constraints.md §7.3, task B10 N7): the device checks
 * the relying party it is about to send its credential to. These rules protect the device, never
 * the relying party: verifiers ignore `net.server`, and a modified device can skip them.
 *
 * Latency needs a reply only the server could make: the device sends `DBA-RTT-Challenge`, the
 * site answers `DBA-RTT` (a `dba-rtt+jwt` signed by one of the audience's registered
 * `server_keys` over the challenge, method and URL), and the device times it.
 */
export const RTT_ECHO_TYP = 'dba-rtt+jwt';
export const RTT_CHALLENGE_HEADER = 'DBA-RTT-Challenge';
export const RTT_ECHO_HEADER = 'DBA-RTT';
const CHALLENGE = /^[A-Za-z0-9_-]{22,86}$/;
/** An echo's iat may differ from the device's clock by at most this many seconds. */
export const RTT_ECHO_SKEW_S = 60;

/** A fresh challenge for one timed round trip (32 random bytes, base64url). */
export function newRttChallenge() {
  return b64u(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * For a site: the `DBA-RTT` header answering a request's `DBA-RTT-Challenge`, signed with one of
 * the audience's server keys ({ privateKey, kid }); {} when the request asks for none. Add it to
 * any response, as early as possible (the device times the whole round trip).
 *   const extra = await rttEcho(request, { privateKey, kid });  // { 'DBA-RTT': … } or {}
 */
export async function rttEcho(request, { privateKey, kid, now = Math.floor(Date.now() / 1000) }) {
  const chal = request.headers.get(RTT_CHALLENGE_HEADER);
  if (typeof chal !== 'string' || !CHALLENGE.test(chal)) return {};
  const jws = await signJws({ typ: RTT_ECHO_TYP, kid }, { chal, htm: request.method, htu: htu(request.url), iat: now }, privateKey);
  return { [RTT_ECHO_HEADER]: jws };
}

/**
 * For a device: did the audience's server sign this echo of our challenge for this request?
 * `keys` is the audience's `server_keys` (public JWKs with `kid`).
 */
export async function verifyRttEcho(echo, { keys, challenge, method, url, now = Math.floor(Date.now() / 1000) }) {
  let decoded;
  try { decoded = decodeJws(String(echo ?? '').trim(), 4096); } catch { return false; }
  const { header, payload } = decoded;
  if (header.typ !== RTT_ECHO_TYP || header.alg !== 'ES256') return false;
  const key = (Array.isArray(keys) ? keys : []).find(k => k?.kid === header.kid);
  if (!key || !await verifyJws(echo.trim(), key, 4096)) return false;
  return payload.chal === challenge && payload.htm === method && payload.htu === htu(url)
    && Number.isSafeInteger(payload.iat) && Math.abs(payload.iat - now) <= RTT_ECHO_SKEW_S;
}

/**
 * The server rules a device must meet for one site: `null` when some grant for it has no
 * `net.server` (that grant asks nothing of the server), else the list of rules, one of which must
 * pass. `namespace` limits it to grants with actions for that site (e.g. "hashbin").
 */
export function serverRules(grants, namespace) {
  const mine = (Array.isArray(grants) ? grants : []).filter(g => !namespace || (Array.isArray(g?.actions) && g.actions.some(a => typeof a === 'string' && a.startsWith(`${namespace}:`))));
  if (!mine.length || mine.some(g => !g?.net?.server)) return null;
  return mine.map(g => g.net.server);
}

/** What a server rule needs the device to find out: { addresses, latency, route } booleans. */
export function serverNeeds(rules) {
  const all = Array.isArray(rules) ? rules : [];
  return { addresses: all.some(r => r.addresses), latency: all.some(r => r.latency), route: all.some(r => r.route) };
}

/**
 * Reasons one `net.server` rule fails for this connection (none: it passes). `context`:
 * { address (the server address the device connects to), rtt_ms (a timed, signed echo),
 * address_lists, dns, route / route_error (from verifyResponseRoute) }. With a `route`, the
 * rule's addresses are the last relay's `upstream`, since the device does not see the site itself
 * (done/server_routes.md §1); the route itself is checked as the evaluator checks a client route.
 */
export function checkNetServer(rule, context = {}) {
  const reasons = [];
  const routed = Boolean(rule?.route);
  const ip = routed ? (context.route?.upstream ?? undefined) : context.address;
  checkNetClient({ ...(rule?.addresses ? { addresses: rule.addresses } : {}), ...(rule?.latency ? { latency: rule.latency } : {}), ...(routed ? { route: rule.route } : {}) },
    { location: { network: { ip, rtt_ms: context.rtt_ms } }, address_lists: context.address_lists, dns: context.dns, online: false,
      ...(routed ? { route: context.route, route_error: context.route_error ?? (context.route ? null : 'server_route_missing') } : {}) }, reasons, {});
  return reasons;
}

/** Does any rule pass? { ok, reasons: [per rule] }. */
export function meetsServerRules(rules, context) {
  if (rules === null) return { ok: true, reasons: [] };
  const reasons = rules.map(rule => checkNetServer(rule, context));
  return { ok: reasons.some(r => r.length === 0), reasons };
}
