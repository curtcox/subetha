/**
 * Sessions for a site whose users are devices (spec/device-sign-in.md §4): started by a request the
 * device signed with a credential whose grants allow `<namespace>:sign-in`, named by the device's
 * key id, and over as soon as that credential is revoked or expires.
 */
import { credentialDeviceKeyId } from './device-key.js';
import { VerificationError } from './credential.js';

/**
 * createDeviceSessions({ verifier, namespace, maxAgeSeconds, now })
 *   verifier      — a createVerifier for the site
 *   maxAgeSeconds — the longest a session lasts (default 12 hours); a credential's end comes first
 * start(request) answers { ok: true, session } or { ok: false, status, code }. Store the session (it is
 * plain JSON) under an id of your own and give the browser that id in an HttpOnly cookie. Call
 * check(session) on each request: { ok: false, code } once it is over. A grant with gates or counted
 * uses answers online_required: send those through "Sign in with devicebasedauth.org" instead.
 */
export function createDeviceSessions({ verifier, namespace, maxAgeSeconds = 43200, now = () => Math.floor(Date.now() / 1000) }) {
  if (!verifier || !namespace) throw new Error('createDeviceSessions needs verifier and namespace');

  async function start(request, context = {}) {
    const result = await verifier.verifyRequest(request, { ...context, action: `${namespace}:sign-in` });
    if (!result.allow) return { ok: false, status: result.status, code: result.code, message: result.message, reasons: result.reasons, headers: result.headers };
    const payload = result.credential;
    // A bearer token (an access or connector token) names no device key: it does not prove who sent it.
    if (!payload?.cnf?.jkt) return { ok: false, status: 403, code: 'device_required', message: 'Only a device signs in here' };
    return { ok: true, session: { user: credentialDeviceKeyId(payload), account: payload.acct, credential_id: payload.cid, status: payload.status, started_at: now(), expires_at: Math.min(payload.exp, now() + maxAgeSeconds) } };
  }

  async function check(session) {
    if (!session?.status || !(session.expires_at > now())) return { ok: false, status: 401, code: 'session_expired' };
    try { if (await verifier.isRevoked(session)) return { ok: false, status: 401, code: 'revoked' }; }
    catch (error) { if (error instanceof VerificationError) return { ok: false, status: 503, code: error.code, message: error.message }; throw error; }
    return { ok: true, user: session.user, account: session.account };
  }

  return { start, check };
}
