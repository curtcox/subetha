/**
 * Helpers for a site that accepts devicebasedauth.org credentials as API keys (device-bound) and
 * as a sign-in method. Built on createVerifier; used by hashbin.org and cronly.org.
 */
import { createVerifier } from './verifier.js';
import { decodeJws, verifyJws, sha256b64u, b64u } from './jose.js';

/**
 * createSiteAuth({ audience, namespace, scopes, linkedUser, issuer, fetch, now, online })
 *   namespace  — the site's action namespace ("hashbin")
 *   scopes     — the site's own scope names ("content:write", …); actions are `${namespace}:${scope}`
 *   linkedUser — async (dbaAccount, { request, payload }) => local user id, or null when not linked
 * authenticate(request) returns null when the request carries no DBA credential (fall through to
 * the site's other auth), or { ok: false, status, code } / { ok: true, userId, scopes, … }.
 */
export function createSiteAuth({ audience, namespace, scopes, linkedUser, ...verifierOptions }) {
  if (!namespace || !Array.isArray(scopes) || typeof linkedUser !== 'function') throw new Error('createSiteAuth needs namespace, scopes and linkedUser');
  const verifier = createVerifier({ audience, ...verifierOptions });
  const actions = [...new Set([...scopes, 'session'])].map(scope => `${namespace}:${scope}`);

  async function authenticate(request) {
    const auth = await verifier.authenticateRequest(request);
    if (!auth.ok) return auth.code === 'credential_required' ? null : { ok: false, status: auth.status, code: auth.code, message: auth.message };
    const { payload, proof } = auth;
    const userId = await linkedUser(payload.acct, { request, payload, kind: auth.kind });
    if (!userId) return { ok: false, status: 403, code: 'account_not_linked', message: `Link devicebasedauth.org account ${payload.acct} to your ${audience} account first`, dba_account: payload.acct };
    const allowed = verifier.allowedActions(payload, actions, { request, proof }).map(a => a.slice(namespace.length + 1));
    // The tightest spend cap among this site's grants applies to everything the credential does
    // here; caps on other sites' grants are theirs to enforce.
    const ours = payload.grants.filter(g => Array.isArray(g.actions) && g.actions.some(a => a.startsWith(`${namespace}:`)));
    const caps = ours.map(g => g.limits?.spend_usd_per_month).filter(v => v !== undefined);
    return {
      ok: true, userId, dbaAccount: payload.acct, deviceId: payload.sub, credentialId: payload.cid, kind: auth.kind,
      session: allowed.includes('session'), scopes: allowed.filter(s => s !== 'session'),
      caveats: caps.length ? { spend_usd_per_month: Math.min(...caps) } : {},
      payload, proof
    };
  }

  /** Decide one action for an authenticated result, including resource-scoped grants. */
  function allows(result, action, resource) {
    return result?.ok === true && verifier.decide(result.payload, { action: `${namespace}:${action}`, resource }, { proof: result.proof }).allow;
  }

  return { authenticate, allows, verifier };
}

/** How long before a sign-in begins a confirmation still counts, with a minute for clocks that differ. */
const CONFIRMED_FOR_S = 11 * 60;

/**
 * OpenID Connect client for "Sign in with devicebasedauth.org" and account linking
 * (authorization code + PKCE S256; no client secret).
 *   const oidc = createOidcClient({ clientId: 'hashbin.org', redirectUri: 'https://hashbin.org/auth/dba/callback' });
 *   const { url, state } = await oidc.begin();   // store state server-side (or signed cookie), redirect to url
 *   const claims = await oidc.finish(callbackUrlSearchParams, state);  // { sub, acct, sid?, dev?, cid?, … }
 */
export function createOidcClient({ clientId, redirectUri, issuer = 'https://devicebasedauth.org', fetch: fetcher = (...a) => globalThis.fetch(...a), now = () => Math.floor(Date.now() / 1000) }) {
  let discovery = null; let jwks = null;
  // Only successful responses are cached, so one outage cannot poison later sign-ins.
  async function getJson(url) {
    const response = await fetcher(url);
    if (!response.ok) throw Object.assign(new Error(`${url} returned ${response.status}`), { code: 'issuer_unavailable' });
    return response.json();
  }
  const config = async () => discovery ||= await getJson(`${issuer}/.well-known/openid-configuration`);

  /**
   * Start a sign-in. `account` names the one account it must be: any other is refused, there and
   * again in finish(). `login_hint` only suggests one. `prompt: 'login'` has the person confirm it
   * is them: finish() refuses an ID token that does not say they did in the last 10 minutes.
   */
  async function begin({ scope = 'openid profile', account, login_hint, prompt } = {}) {
    const c = await config();
    const random = () => b64u(crypto.getRandomValues(new Uint8Array(32)));
    const state = { state: random(), nonce: random(), verifier: random(), ...(account === undefined ? {} : { sub: account }), ...(String(prompt ?? '').split(' ').includes('login') ? { confirmed_since: now() - CONFIRMED_FOR_S } : {}) };
    const url = new URL(c.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope, state: state.state, nonce: state.nonce, code_challenge: await sha256b64u(state.verifier), code_challenge_method: 'S256', ...(login_hint === undefined ? {} : { login_hint }), ...(prompt === undefined ? {} : { prompt }), ...(account === undefined ? {} : { claims: JSON.stringify({ id_token: { sub: { essential: true, value: account } } }) }) })) url.searchParams.set(k, v);
    return { url: url.toString(), state };
  }

  /** The issuer's key with this kid, reading its JWKS again once for one published since. */
  async function issuerKey(kid, uri) {
    jwks ||= await getJson(uri);
    const known = () => jwks.keys?.find(k => k.kid === kid);
    if (!known()) jwks = await getJson(uri);
    return known();
  }

  /** Whether an ID token's claims are for this client and this sign-in (OpenID Connect Core §3.1.3.7). */
  function claimsAccepted(payload, { iss, nonce }) {
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    return payload.iss === iss && audiences.includes(clientId) && (audiences.length === 1 || payload.azp === clientId)
      && payload.nonce === nonce && !(payload.exp < now() - 60);
  }

  async function finish(params, saved) {
    const p = params instanceof URLSearchParams ? params : new URLSearchParams(params);
    if (p.get('error')) throw Object.assign(new Error(`Sign-in was not completed: ${p.get('error')}`), { code: p.get('error') });
    if (!saved || p.get('state') !== saved.state) throw Object.assign(new Error('State mismatch'), { code: 'invalid_state' });
    const c = await config();
    const response = await fetcher(c.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: p.get('code') || '', redirect_uri: redirectUri, client_id: clientId, code_verifier: saved.verifier }).toString() });
    const tokens = await response.json();
    if (!response.ok) throw Object.assign(new Error(tokens.error_description || 'Token exchange failed'), { code: tokens.error });
    const { header, payload } = decodeJws(tokens.id_token);
    const key = await issuerKey(header.kid, c.jwks_uri);
    if (!key || !await verifyJws(tokens.id_token, key)) throw Object.assign(new Error('ID token signature is invalid'), { code: 'invalid_id_token' });
    if (!claimsAccepted(payload, { iss: c.issuer, nonce: saved.nonce })) throw Object.assign(new Error('ID token claims are invalid'), { code: 'invalid_id_token' });
    if (saved.sub !== undefined && payload.sub !== saved.sub) throw Object.assign(new Error('Another account signed in than the one asked for'), { code: 'account_mismatch' });
    if (saved.confirmed_since !== undefined && !(payload.dba_confirmed_at >= saved.confirmed_since)) throw Object.assign(new Error('The person did not confirm it was them'), { code: 'not_confirmed' });
    return payload;
  }

  return { begin, finish };
}
