// Signed events devicebasedauth.org pushes to an audience's webhook (spec/events.md).
// Events are compact JWS signed with the issuer key, so an audience verifies them with the same
// JWKS it already trusts for credentials: there is no per-audience shared secret to leak.
import { decodeJws, verifyJws } from './jose.js';
import { VerificationError, CLOCK_SKEW, DEFAULT_ISSUER } from './credential.js';

export const EVENT_TYP = 'dba-event+jwt';
export const EVENT_TYPES = Object.freeze(['credentials.revoked', 'sessions.revoked', 'events.consent', 'account.changed', 'webhook.test']);
/** Events older than this are refused, so a captured body cannot be replayed much later. */
export const EVENT_MAX_AGE = 600;

const ACCOUNT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

const fail = (code, message) => { throw new VerificationError(code, message); };

const accountProblems = payload => typeof payload.account === 'string' && ACCOUNT_ID.test(payload.account) ? [] : ['account must be a DBA account id'];

function revokedProblems(c, i) {
  const problems = [];
  if (typeof c?.cid !== 'string') problems.push(`credentials[${i}].cid is required`);
  if (!Number.isSafeInteger(c?.status?.idx) || c.status.idx < 0 || typeof c?.status?.uri !== 'string') problems.push(`credentials[${i}].status must be { idx, uri }`);
  if (!Number.isSafeInteger(c?.exp)) problems.push(`credentials[${i}].exp must be an integer`);
  return problems;
}

function sessionProblems(s, i) {
  const problems = [];
  if (typeof s?.sid !== 'string' || !ACCOUNT_ID.test(s.sid)) problems.push(`sessions[${i}].sid is required`);
  if (typeof s?.sub !== 'string' || !ACCOUNT_ID.test(s.sub)) problems.push(`sessions[${i}].sub is required`);
  if (!Number.isSafeInteger(s?.revoked_at)) problems.push(`sessions[${i}].revoked_at must be an integer`);
  return problems;
}

function changeProblems(e, i) {
  const problems = [];
  if (typeof e?.id !== 'string' || !e.id) problems.push(`entries[${i}].id is required`);
  if (typeof e?.type !== 'string' || !/^[a-z_]+\.[a-z_]+$/.test(e.type)) problems.push(`entries[${i}].type must be an audit entry type`);
  if (!Number.isSafeInteger(e?.at)) problems.push(`entries[${i}].at must be an integer`);
  return problems;
}

const isTypeList = types => Array.isArray(types) && types.length <= 12 && new Set(types).size === types.length && types.every(t => typeof t === 'string' && /^[a-z]+\.[a-z_]+$/.test(t));

/** What each event type's own members must be, as problems (webhook.test has none). */
const TYPE_PROBLEMS = {
  'credentials.revoked': ({ credentials }) => Array.isArray(credentials) && credentials.length ? credentials.flatMap(revokedProblems) : ['credentials must be a non-empty list'],
  'sessions.revoked': ({ sessions }) => Array.isArray(sessions) && sessions.length && sessions.length <= 100 ? sessions.flatMap(sessionProblems) : ['sessions must list 1–100 revoked sessions'],
  'events.consent': payload => [
    ...accountProblems(payload),
    ...(isTypeList(payload.types) ? [] : ['types must list at most 12 distinct event types']),
    ...(Number.isSafeInteger(payload.version) && payload.version >= 1 ? [] : ['version must be a positive integer'])
  ],
  'account.changed': payload => [
    ...accountProblems(payload),
    ...(Array.isArray(payload.entries) && payload.entries.length && payload.entries.length <= 100 ? payload.entries.flatMap(changeProblems) : ['entries must list 1–100 changes'])
  ]
};

/**
 * Check an event payload's shape. Returns a list of problems (empty when valid).
 * credentials.revoked carries { credentials: [{ cid, jti, exp, status: { idx, uri } }] }.
 * sessions.revoked carries { sessions: [{ sid, sub, revoked_at }] }: sign-in sessions whose
 * backing device credential was revoked, matched to the ID token's `sid` (spec/events.md §5b).
 * events.consent carries { account, types, version }: the site-event types this audience may now
 * send for that DBA account (an empty list: none), newest version wins (spec/site-events.md).
 * account.changed carries { account, entries: [{ id, type, at }] }: takeover-sensitive changes to the
 * account that owns this audience, by audit entry. Types are open: new ones may appear.
 */
export function validateEventPayload(payload) {
  const errors = [];
  if (typeof payload?.jti !== 'string' || !payload.jti) errors.push('jti is required');
  if (typeof payload?.aud !== 'string') errors.push('aud must be one audience name');
  if (!Number.isSafeInteger(payload?.iat)) errors.push('iat must be an integer');
  if (!EVENT_TYPES.includes(payload?.type)) errors.push(`type must be one of ${EVENT_TYPES.join(', ')}`);
  else errors.push(...(TYPE_PROBLEMS[payload.type]?.(payload) ?? []));
  return errors;
}

/**
 * Verify a webhook body: signature by a key in jwks, issuer, audience, age and shape.
 * Returns { header, payload }; throws VerificationError (codes: invalid_format, wrong_type,
 * unknown_kid, invalid_signature, wrong_issuer, wrong_audience, stale_event, invalid_claims).
 */
export async function verifyEvent(jws, { jwks, issuer = DEFAULT_ISSUER, audience, now = Math.floor(Date.now() / 1000), maxAge = EVENT_MAX_AGE } = {}) {
  let decoded;
  try { decoded = decodeJws(String(jws ?? '').trim()); } catch { fail('invalid_format', 'Not a compact JWS'); }
  const { header, payload } = decoded;
  if (header.typ !== EVENT_TYP) fail('wrong_type', `Expected typ ${EVENT_TYP}`);
  const jwk = jwks?.keys?.find(k => k.kid === header.kid);
  if (!jwk) fail('unknown_kid', `Unknown signing key ${header.kid}`);
  if (!await verifyJws(String(jws).trim(), jwk)) fail('invalid_signature', 'Signature does not verify');
  if (payload.iss !== issuer) fail('wrong_issuer', `Issuer is not ${issuer}`);
  const problems = validateEventPayload(payload);
  if (problems.length) fail('invalid_claims', problems.join('; '));
  if (audience !== undefined && payload.aud !== audience) fail('wrong_audience', `Not addressed to ${audience}`);
  if (payload.iat > now + CLOCK_SKEW || payload.iat < now - maxAge) fail('stale_event', 'Event is too old (or from the future)');
  return { header, payload };
}
