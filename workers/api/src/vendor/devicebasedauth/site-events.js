// Shared event envelopes. Keys and expected issuer/account come from trusted receiver config.
import { decodeJws, verifyJws, signJws } from './jose.js';
import { VerificationError, CLOCK_SKEW } from './credential.js';

export const SITE_EVENT_TYP = 'site-event+jwt';
export const SITE_EVENT_MAX_AGE = 600;
export const SITE_EVENT_MAX_LENGTH = 4096;
export const SITE_EVENT_TYPES = Object.freeze(['balance.low', 'balance.deposited', 'transfer.completed', 'account.frozen', 'account.link_removed', 'credential.revoked', 'run.finished', 'run.failed', 'content.published', 'content.expiring', 'alias.expiring', 'endpoint.failed',
  'anthropic.link_failed', 'anthropic.link_limited', 'openai.link_failed', 'openai.link_limited', 'microsoft.link_failed', 'microsoft.link_limited', 'google.link_failed', 'google.link_limited',
  'github.event', 'microsoft.event', 'google.event']);
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9_.:-]/.test(value);
const ORIGIN = /^(?:https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::[1-9][0-9]{0,4})?$/;
const fail = (code, message) => { throw new VerificationError(code, message); };
const origin = value => typeof value === 'string' && value.length <= 255 && value.trim() === value && ORIGIN.test(value) && Number(value.match(/:(\d+)$/)?.[1] || 1) <= 65535;

/** Shape only; event data is untrusted application input even after signature verification. */
export function validateSiteEventPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ['payload must be an object'];
  const problems = [];
  if (!origin(payload.iss)) problems.push('iss must be an HTTPS origin (or HTTP loopback)');
  if (!identifier(payload.acct)) problems.push('acct must name the DBA account');
  if (!identifier(payload.jti)) problems.push('jti must be an event identifier');
  if (!Number.isSafeInteger(payload.iat) || payload.iat < 0) problems.push('iat must be a NumericDate');
  if (!SITE_EVENT_TYPES.includes(payload.type)) problems.push('type must be a known site event');
  if (!payload.data || typeof payload.data !== 'object' || Array.isArray(payload.data)) problems.push('data must be an object');
  return problems;
}

/** Verify one bounded envelope with explicit trusted keys, emitting site and recipient account. No HTTP. */
export async function verifySiteEvent(jws, { jwks, issuer, account, now = Math.floor(Date.now() / 1000) } = {}) {
  let decoded;
  try { decoded = decodeJws(jws, SITE_EVENT_MAX_LENGTH); } catch { fail('invalid_format', 'Site event is not a bounded compact JWS'); }
  const { header, payload } = decoded;
  if (header.typ !== SITE_EVENT_TYP) fail('wrong_type', `Expected typ ${SITE_EVENT_TYP}`);
  if (header.crit !== undefined || header.b64 !== undefined) fail('invalid_format', 'Unsupported JWS extension');
  const keys = typeof header.kid === 'string' && header.kid.length > 0 && header.kid.length <= 128 && Array.isArray(jwks?.keys) ? jwks.keys.filter(key => key?.kid === header.kid) : [];
  if (keys.length !== 1) fail('unknown_kid', 'Expected one trusted key for the event kid');
  let valid = false;
  try { valid = await verifyJws(jws, keys[0], SITE_EVENT_MAX_LENGTH); } catch { /* Malformed trusted key fails closed. */ }
  if (!valid) fail('invalid_signature', 'Site event signature does not verify');
  if (!origin(issuer) || payload.iss !== issuer) fail('wrong_issuer', 'Site event is not from the configured issuer');
  const problems = validateSiteEventPayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (!identifier(account) || payload.acct !== account) fail('wrong_account', 'Site event is not for the configured DBA account');
  if (!Number.isSafeInteger(now) || now < 0) fail('invalid_options', 'now must be a NumericDate');
  if (payload.iat > now + CLOCK_SKEW || payload.iat < now - SITE_EVENT_MAX_AGE) fail('stale_event', 'Site event is too old or from the future');
  return { header, payload };
}

/** Emit a bounded site event using the site's own active signing key. */
export async function signSiteEvent(payload, signer) {
  const problems = validateSiteEventPayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  const jws = await signJws({ typ: SITE_EVENT_TYP, kid: signer.kid }, payload, signer.key);
  if (jws.length > SITE_EVENT_MAX_LENGTH) fail('invalid_claims', 'Site event exceeds 4096 bytes');
  return jws;
}
