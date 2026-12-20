/**
 * A caching verifier for relying parties. Verifies credentials offline with the issuer's
 * JWKS and status lists (both CDN-served and cached here), and optionally online.
 */
import { verifyJws, decodeJws } from './jose.js';
import { verifyCredential, verifyProof, verifyConfirmation, ReplayCache, VerificationError, DEFAULT_ISSUER, STATUS_LIST_TYP, CLOCK_SKEW } from './credential.js';
import { evaluateGrants } from './grants.js';
import { ACCOUNT_ID, grantorAccounts } from './grantors.js';
import { verifyStatement as checkStatement } from './statement.js';
import { MESSAGE_REPLAY_TTL, messageVerifier } from './message.js';
import { decodeStatusList, getBit } from './status-list.js';
import { verifyEvent } from './events.js';
import { createRttChallenger, rttChallengeNeeded } from './rtt.js';
import { createDohResolver, grantDnsNames } from './dns.js';
import { createAddressListResolver, grantAddressLists } from './address-lists.js';
import { ROLE_ID, createRoleResolver, grantRoles, roleUri } from './roles.js';
import { createAreaListResolver, createHoursListResolver, grantNamedLists } from './named-lists.js';
import { routeFromHeaders, verifyRoute } from './route.js';
import { clientCertFromRequest, clientCertMatchesCa } from './client-cert.js';

/** Bitwise OR of two status lists (the longer length). */
function unionBits(a, b) {
  const out = new Uint8Array(Math.max(a.length, b.length));
  out.set(a.length >= b.length ? a : b);
  const shorter = a.length >= b.length ? b : a;
  for (let i = 0; i < shorter.length; i++) out[i] |= shorter[i];
  return out;
}

/**
 * Read Cloudflare's request.cf (when present) into a network location. The client address comes
 * from the CF-Connecting-IP header only where Cloudflare set it: on Cloudflare Workers, whose
 * requests carry `request.cf`, or when the caller says a proxy it trusts sets the header
 * (`trustProxyHeaders`). Anywhere else a client could send the header itself and pass an address
 * rule, so it is ignored; pass the socket's address as check.location.network.ip instead.
 */
export function networkLocation(request, { trustProxyHeaders = false } = {}) {
  const onCloudflare = request.cf !== null && typeof request.cf === 'object';
  const cf = onCloudflare ? request.cf : {};
  const ip = (onCloudflare || trustProxyHeaders === true) ? request.headers.get('CF-Connecting-IP') || undefined : undefined;
  const lat = cf.latitude !== undefined ? Number(cf.latitude) : undefined;
  const lon = cf.longitude !== undefined ? Number(cf.longitude) : undefined;
  if (!cf.country && !ip && lat === undefined) return undefined;
  return { country: cf.country, region: cf.country && cf.regionCode ? `${cf.country}-${cf.regionCode}` : undefined, lat, lon, ip };
}

/** Pull the credential and proof out of request headers. */
export function credentialFromRequest(request) {
  const auth = (request.headers.get('Authorization') || '').trim();
  const space = auth.indexOf(' ');
  const scheme = space > 0 ? auth.slice(0, space).toLowerCase() : '';
  const value = space > 0 ? auth.slice(space + 1).trim() : '';
  // HTTP authentication schemes are case-insensitive (RFC 9110 §11.1).
  if (scheme === 'dba') return { kind: 'device', credential: value, proof: request.headers.get('DPoP') || undefined };
  if (scheme === 'bearer') {
    const token = value;
    // Only DBA access tokens are claimed here; other bearer tokens belong to the site.
    try {
      const part = i => JSON.parse(atob(token.split('.')[i].replaceAll('-', '+').replaceAll('_', '/')));
      const header = part(0);
      if (header.typ === 'dba-access+jwt') return { kind: 'access', credential: token };
      // at+jwt is a common type; only DBA's connector tokens (svc "connector") are claimed.
      if (header.typ === 'at+jwt' && part(1).svc === 'connector') return { kind: 'connector', credential: token };
    } catch { /* not ours */ }
  }
  return null;
}

/**
 * createVerifier({ audience, issuer, fetch, jwksTtl, jwksCooldown, statusTtl, replay, now, online })
 *   audience  — your audience name, e.g. "hashbin.org" (required)
 *   jwksCooldown — seconds between JWKS refetches forced by an unknown kid (default 30)
 *   online    — { apiKey } to enable verifyOnline (POST {issuer}/api/v1/authorize)
 *   acceptConnectorTokens — true to take connector tokens (spec/credential.md §6d): bearer tokens
 *               DBA gives an MCP client (Claude, ChatGPT, …) the owner connected to your site. They
 *               carry grants like an access token, with kind "connector". Refused by default.
 *   names     — who you are, for verifyMessage (spec/messages.md): your device:<dk_…> and
 *               role:<role_…> names, and the audience if you are that site. Default: [audience].
 *   messageReplay — remembers message ids (12 minutes); default durableReplayCache's own when that
 *               is `replay`, else in memory. false only if you check replays yourself.
 *   accounts  — issuing accounts to accept (credentials' `acct`), e.g. ["acct_…"]: others are refused
 *               with 403 grantor_not_accepted. With catalog: true, the audience record's own
 *               grantable_by (todo/device_principals.md DP1) is applied as well. Default: any account.
 *   refuseWorkloads — true to refuse workload credentials (spec/credential.md §6c: a GitHub Actions
 *               or Google job's credential, with a `wl` claim) with 403 workload_not_accepted, for
 *               sites or routes that reserve their actions for people. Accepted by default.
 *   catalog   — your action catalog's gate policies (spec/evaluation.md §3.8): true to fetch your
 *               audience's public record from the issuer (cached like the JWKS; requests fail
 *               closed with 503 catalog_unavailable while it cannot be loaded), or a static list
 *               [{ action, gates: { require, kinds, fail_open } }]. Actions whose entry requires
 *               gates are then online only, and confirmations that passed by timeout are refused
 *               where fail_open is false. Without it, an audience's policy is enforced online only.
 *   rtt       — { secret } to measure round trips for net.client.latency (done/network_constraints.md
 *               §7.1): verifyRequest then answers 401 use_dpop_nonce with a timed nonce in
 *               result.headers, and the device's retry is timed. Without it, pass
 *               check.location.network.rtt_ms yourself or such grants deny with rtt_required.
 *   dns       — true to resolve net.client.addresses.dns names over DNS-over-HTTPS (Cloudflare's
 *               1.1.1.1 through this verifier's fetch), { endpoint, … } for another resolver
 *               (see createDohResolver), or a resolver of your own ({ resolveAll(names) }).
 *               Without it, such names are unresolved and match nothing.
 *   trustProxyHeaders — true when every request reaches this server through Cloudflare (or a
 *               proxy that sets CF-Connecting-IP and strips a client's own), so the header may give
 *               the client's address off Workers. On Workers it is trusted anyway (request.cf);
 *               elsewhere, without this, it is ignored and address rules need check.location.network.
 *   relayAudience — the audience relay credentials name (default devicebasedauth.org; a
 *               self-hosted issuer passes its own). Relay hops are checked for grants with
 *               net.client.route (spec/relays.md).
 *   addressLists — named address lists in net.client.addresses.lists are fetched from the URI the
 *               grant names, checked against the issuer's keys and cached (createAddressListResolver:
 *               60 s fresh, 10 minutes stale while fetches fail, never an older ver). Pass options
 *               ({ maxAge, staleFor }), a resolver of your own ({ resolveAll(refs) }), or false to
 *               not fetch them (they then match nothing).
 *   roles     — roles named in grants' resources (spec/roles.md), fetched and cached the same way.
 *   areaLists, hoursLists — named area lists (where.lists) and hours lists (when.lists), fetched
 *               and cached the same way (spec/lists.md §2); the same options, or false.
 */
/**
 * Whether a verified credential is a workload's (spec/credential.md §6c): it carries the issuer's
 * `wl` claim, or names its device kind `workload`.
 */
export function isWorkload(payload) {
  return Boolean(payload && ((payload.wl && typeof payload.wl === 'object') || payload.device?.kind === 'workload'));
}

export function createVerifier(options = {}) {
  const issuer = options.issuer || DEFAULT_ISSUER;
  const audience = options.audience;
  if (!audience) throw new Error('createVerifier needs an audience');
  const fetcher = options.fetch || ((...args) => globalThis.fetch(...args));
  const clock = options.now || (() => Math.floor(Date.now() / 1000));
  const where = request => networkLocation(request, { trustProxyHeaders: options.trustProxyHeaders === true });
  const relayAudience = options.relayAudience || 'devicebasedauth.org';
  const jwksTtl = options.jwksTtl ?? 3600; const statusTtl = options.statusTtl ?? 300;
  const replay = options.replay === false ? null : options.replay || new ReplayCache();
  let jwksCache = null; const statusCache = new Map();
  let catalog = new Map((Array.isArray(options.catalog) ? options.catalog : []).map(entry => [entry.action, entry]));
  let catalogCache = null; let catalogFailure = null;
  // Issuing accounts accepted (DP1): a static list, and the audience record's grantable_by when the
  // catalog is loaded. null accepts any account.
  if (options.accounts !== undefined && !(Array.isArray(options.accounts) && options.accounts.length && options.accounts.every(a => typeof a === 'string' && ACCOUNT_ID.test(a)))) throw new Error('accounts must be a non-empty list of account ids');
  let recordGrantors = null;
  // Revocations pushed by webhook (handleEvent): "uri#idx" -> credential exp. Checked before the
  // cached status list, so a pushed revocation takes effect before the list's TTL runs out.
  const pushedRevocations = new Map(); const seenEvents = new Map();
  const rtt = options.rtt ? createRttChallenger(options.rtt) : null;
  // Passing measurements a grant's reuse_s lets us remember: "jkt peer" -> { rtt_ms, until }.
  const rttReuse = new Map(); const RTT_REUSE_MAX = 10_000;
  const dns = !options.dns ? null : typeof options.dns.resolveAll === 'function' ? options.dns
    : createDohResolver({ fetch: fetcher, now: clock, ...(options.dns === true ? {} : options.dns) });
  // Named address lists are fetched (signed by the issuer) unless turned off; then they match nothing.
  const listResolver = (option, create) => option === false ? null : typeof option?.resolveAll === 'function' ? option
    : create({ issuer, fetch: fetcher, now: clock, jwks: force => jwks(force), ...(typeof option === 'object' ? option : {}) });
  const addressLists = listResolver(options.addressLists, createAddressListResolver);
  const areaLists = listResolver(options.areaLists, createAreaListResolver);
  const hoursLists = listResolver(options.hoursLists, createHoursListResolver);
  const roles = listResolver(options.roles, createRoleResolver);

  let jwksFailure = null; const statusFailures = new Map();
  const FAILURE_BACKOFF = options.failureBackoff ?? 30;
  // An unknown kid forces a refetch (a new key may be out), but at most once per cooldown:
  // anyone can send a credential with a made-up kid, and each would otherwise cost a JWKS fetch.
  const JWKS_COOLDOWN = options.jwksCooldown ?? 30;

  async function jwks(force = false) {
    const now = clock();
    if (jwksCache && (force ? jwksCache.fetched + JWKS_COOLDOWN > now : jwksCache.expires > now)) return jwksCache.value;
    // While the issuer is unreachable, fail fast instead of fetching on every request.
    if (jwksFailure && jwksFailure.until > now) {
      if (jwksCache) return jwksCache.value;
      throw new VerificationError('jwks_unavailable', jwksFailure.message);
    }
    let response;
    try { response = await fetcher(`${issuer}/.well-known/jwks.json`); } catch (error) { response = { ok: false, status: error.message }; }
    if (!response.ok) {
      jwksFailure = { until: now + FAILURE_BACKOFF, message: `JWKS fetch failed (${response.status})` };
      if (jwksCache) return jwksCache.value;
      throw new VerificationError('jwks_unavailable', jwksFailure.message);
    }
    jwksFailure = null;
    jwksCache = { value: await response.json(), expires: now + jwksTtl, fetched: now };
    return jwksCache.value;
  }

  async function statusBytes(uri) {
    const now = clock(); const cached = statusCache.get(uri);
    if (cached && cached.expires > now) return cached.bytes;
    const failed = statusFailures.get(uri);
    if (failed && failed.until > now) throw new VerificationError('status_unavailable', failed.message);
    let response;
    try { response = await fetcher(uri, { headers: { Accept: 'application/statuslist+jwt' } }); } catch (error) { response = { ok: false, status: error.message }; }
    if (!response.ok) {
      statusFailures.set(uri, { until: now + FAILURE_BACKOFF, message: `Status list fetch failed (${response.status})` });
      throw new VerificationError('status_unavailable', `Status list fetch failed (${response.status})`);
    }
    statusFailures.delete(uri);
    const jws = (await response.text()).trim();
    const keys = await jwks();
    let decoded = null; let kid;
    try { kid = JSON.parse(atob(jws.split('.')[0].replaceAll('-', '+').replaceAll('_', '/'))).kid; } catch { /* handled below */ }
    const key = keys.keys?.find(k => k.kid === kid);
    if (key) { try { decoded = await verifyJws(jws, key); } catch { decoded = null; } }
    if (!decoded || decoded.header.typ !== STATUS_LIST_TYP || decoded.payload.sub !== uri || decoded.payload.iss !== issuer) throw new VerificationError('status_unavailable', 'Status list did not verify');
    if (!Number.isSafeInteger(decoded.payload.exp)) throw new VerificationError('status_unavailable', 'Status list has no expiry');
    if (decoded.payload.exp < now - CLOCK_SKEW) throw new VerificationError('status_unavailable', 'Status list has expired');
    let bytes;
    try { bytes = await decodeStatusList(decoded.payload.status_list); } catch { throw new VerificationError('status_unavailable', 'Status list could not be decoded'); }
    // The issuer never clears a bit (indexes are not reused), so every bit seen set stays set: an
    // older copy from a stale cache cannot bring a revoked credential back (spec/credential.md §7).
    if (cached) bytes = unionBits(bytes, cached.bytes);
    const ttl = Math.min(statusTtl, Number.isSafeInteger(decoded.payload.ttl) ? decoded.payload.ttl : statusTtl);
    statusCache.set(uri, { bytes, expires: now + ttl });
    return bytes;
  }

  /** Load the audience's catalog when options.catalog is true (throws catalog_unavailable). */
  async function loadCatalog() {
    if (options.catalog !== true) return catalog;
    const now = clock();
    if (catalogCache && catalogCache.expires > now) return catalog;
    if (catalogFailure && catalogFailure.until > now) {
      if (catalogCache) return catalog;
      throw new VerificationError('catalog_unavailable', catalogFailure.message);
    }
    let response;
    try { response = await fetcher(`${issuer}/api/v1/audiences/${encodeURIComponent(audience)}`); } catch (error) { response = { ok: false, status: error.message }; }
    let record = null;
    if (response.ok) { try { record = await response.json(); } catch { record = null; } }
    if (!record || record.name !== audience || !Array.isArray(record.catalog)) {
      catalogFailure = { until: now + FAILURE_BACKOFF, message: `Audience catalog fetch failed (${response.status})` };
      // A stale copy is better than none: policies only ever tighten what the grants allow.
      if (catalogCache) return catalog;
      throw new VerificationError('catalog_unavailable', catalogFailure.message);
    }
    catalogFailure = null;
    catalog = new Map(record.catalog.map(entry => [entry.action, entry]));
    recordGrantors = grantorAccounts(record);
    catalogCache = { expires: now + jwksTtl };
    return catalog;
  }

  /** Is the credential revoked? (true / false; throws status_unavailable when unknown) */
  async function isRevoked(payload) {
    const { idx, uri } = payload.status.status_list;
    if (pushedRevocations.has(`${uri}#${idx}`)) return true;
    return getBit(await statusBytes(uri), idx) === 1;
  }

  /** Verify signature, claims and revocation. */
  async function verify(credential, { typ = 'device', aud = audience } = {}) {
    // Reject malformed input before any network fetch.
    try { decodeJws(credential); } catch { throw new VerificationError('invalid_format', 'Not a compact JWS'); }
    let keys = await jwks(); let result;
    try { result = await verifyCredential(credential, { jwks: keys, issuer, audience: aud, now: clock(), typ }); }
    catch (error) {
      // A new signing key may have been published since the cache was filled.
      if (error.code !== 'unknown_kid') throw error;
      keys = await jwks(true); result = await verifyCredential(credential, { jwks: keys, issuer, audience: aud, now: clock(), typ });
    }
    if (await isRevoked(result.payload)) throw new VerificationError('revoked', 'Credential has been revoked');
    if (aud === audience) await checkGrantor(result.payload);
    return result;
  }

  /** Refuse credentials from issuing accounts this audience does not accept (DP1). */
  async function checkGrantor(payload) {
    await loadCatalog();
    if ((options.accounts && !options.accounts.includes(payload.acct)) || (recordGrantors && !recordGrantors.includes(payload.acct))) {
      throw new VerificationError('grantor_not_accepted', `Credentials for ${audience} are accepted only from accounts its owner chose`);
    }
  }

  /**
   * Verify a device statement (spec/credential.md §10) and the credential it names: signature,
   * revocation, audience and freshness. Returns { credential, statement } (each { header, payload }).
   */
  async function verifyStatement(statement, credential, { maxAgeSeconds } = {}) {
    const verified = await verify(credential);
    return { credential: verified, statement: await checkStatement(statement, { credential: verified.payload, audience, maxAgeSeconds, now: clock() }) };
  }

  /** Verify a confirmation (§9) made for this credential; its payload. */
  async function confirm(jws, credential) {
    const check = keys => verifyConfirmation(jws, { jwks: keys, issuer, credential, audience });
    try { return (await check(await jwks())).payload; }
    catch (error) {
      if (error.code !== 'unknown_kid') throw new VerificationError(`confirmation_${error.code}`, error.message);
      try { return (await check(await jwks(true))).payload; } catch (again) { throw new VerificationError(`confirmation_${again.code}`, again.message); }
    }
  }

  const failureStatus = code => ['jwks_unavailable', 'status_unavailable', 'catalog_unavailable'].includes(code) ? 503 : code === 'grantor_not_accepted' ? 403 : 401;

  /**
   * Verify an incoming request's credential (and proof) without deciding an action yet.
   * Returns { ok: true, kind, payload, proof } or { ok: false, status, code, message }.
   */
  async function authenticateRequest(request, { clientCert } = {}) {
    const found = credentialFromRequest(request);
    if (!found) return { ok: false, status: 401, code: 'credential_required' };
    try {
      if (found.kind === 'access' && options.acceptAccessTokens === false) return { ok: false, status: 401, code: 'access_tokens_not_accepted' };
      if (found.kind === 'connector' && options.acceptConnectorTokens !== true) return { ok: false, status: 401, code: 'connector_tokens_not_accepted' };
      const { payload } = await verify(found.credential, { typ: found.kind });
      if (options.refuseWorkloads === true && isWorkload(payload)) return { ok: false, status: 403, code: 'workload_not_accepted' };
      // CA-bound connector tokens (VX6/OA1 §6.3): require a verified client certificate chained to cnf.ca.
      let verifiedCert = null;
      if (found.kind === 'connector' && payload.cnf?.ca !== undefined) {
        const cert = clientCert ?? clientCertFromRequest(request);
        if (!cert || cert.verified !== true) return { ok: false, status: 401, code: 'client_certificate_required', message: 'This connector token requires a verified mTLS client certificate' };
        if (!clientCertMatchesCa(cert, payload.cnf.ca)) return { ok: false, status: 401, code: 'client_certificate_mismatch', message: 'Client certificate was not issued by the required CA' };
        verifiedCert = cert;
      }
      await loadCatalog();
      let proof = null;
      if (found.kind === 'device') {
        if (!found.proof) return { ok: false, status: 401, code: 'proof_required' };
        proof = await verifyProof(found.proof, { method: request.method, url: request.url, credential: found.credential, jkt: payload.cnf.jkt, now: clock(), replay });
      }
      // A confirmation that does not verify is refused rather than ignored: it was presented as
      // this credential's and is not (spec/credential.md §9).
      let confirmation = null;
      const confirmationHeader = found.kind === 'device' ? request.headers.get('DBA-Confirmation') : null;
      if (confirmationHeader) confirmation = await confirm(confirmationHeader.trim(), payload);
      return { ok: true, kind: found.kind, payload, proof, confirmation, credential: found.credential, clientCert: verifiedCert };
    } catch (error) {
      if (error instanceof VerificationError) return { ok: false, status: failureStatus(error.code), code: error.code, message: error.message };
      throw error;
    }
  }

  /**
   * Verify an incoming request end to end and decide one action.
   * check: { action, resource, location: { network, device }, clientCert?, chatgpt_workspace? }
   * Returns { allow, status, code, reasons, credential, device, account, grant, caveats, online_required }.
   */
  async function verifyRequest(request, check) {
    const auth = await authenticateRequest(request, { clientCert: check?.clientCert });
    if (!auth.ok) return { allow: false, status: auth.status, code: auth.code, message: auth.message, reasons: [] };
    const resolved = { ...await lookUp(auth.payload), ...await checkRoute(auth, check, request) };
    if (!rtt || auth.kind !== 'device') return decide(auth.payload, check, { request, proof: auth.proof, confirmation: auth.confirmation, resolved, clientCert: auth.clientCert });
    return decideTimed(auth, check, request, resolved);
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

  /** The named lists and DNS answers a credential's grants need. */
  async function lookUp(payload) {
    const { grants } = payload;
    const names = dns ? grantDnsNames(grants) : [];
    const fetchLists = (resolver, refs) => resolver && refs.length ? resolver.resolveAll(refs) : null;
    const [dnsAnswers, listCopies, areaCopies, hoursCopies, roleCopies] = await Promise.all([names.length ? dns.resolveAll(names) : null,
      fetchLists(addressLists, grantAddressLists(grants)), fetchLists(areaLists, grantNamedLists(grants, 'area')), fetchLists(hoursLists, grantNamedLists(grants, 'hours')), fetchLists(roles, grantRoles(payload))]);
    return { ...(dnsAnswers ? { dns: dnsAnswers } : {}), ...(listCopies ? { address_lists: listCopies } : {}), ...(areaCopies ? { area_lists: areaCopies } : {}), ...(hoursCopies ? { hours_lists: hoursCopies } : {}), ...(roleCopies ? { roles: roleCopies } : {}) };
  }

  /**
   * Relay hops (net.client.route, spec/relays.md): checked only when a grant asks for a route and
   * the request carries DBA-Route; relay credentials are verified like any credential, for the
   * issuer's own audience (relayAudience, default devicebasedauth.org). { route } or { route_error }.
   */
  async function checkRoute(auth, check, request) {
    if (auth.kind !== 'device' || !auth.payload.grants?.some(g => g?.net?.client?.route || g?.net?.client?.addresses?.of === 'origin')) return {};
    const carried = routeFromHeaders(request.headers);
    if (!carried) return {};
    const peer = (check.location?.network ?? where(request))?.ip;
    return verifyRoute({ ...carried, proof: request.headers.get('DPoP'), peer, audience, account: auth.payload.acct, now: clock(), verifyRelay: async jws => (await verify(jws, { aud: relayAudience })).payload });
  }

  /** decide, with the device's round trip measured by a timed DPoP nonce (net.client.latency). */
  async function decideTimed(auth, check, request, resolved) {
    const network = check.location?.network ?? where(request) ?? {};
    const bind = { jkt: auth.payload.cnf.jkt, peer: network.ip };
    const reuseKey = `${bind.jkt} ${bind.peer ?? ''}`; const now = clock();
    const remembered = rttReuse.get(reuseKey);
    if (remembered && remembered.until <= now) rttReuse.delete(reuseKey);
    const measured = await rtt.check(auth.proof?.nonce, bind) ?? (remembered && remembered.until > now ? { rtt_ms: remembered.rtt_ms, samples: Infinity } : null);
    const timedCheck = measured && network.rtt_ms === undefined ? { ...check, location: { ...check.location, network: { ...network, rtt_ms: measured.rtt_ms } } } : check;
    const result = decide(auth.payload, timedCheck, { request, proof: auth.proof, confirmation: auth.confirmation, resolved });
    if (result.allow) {
      const reuse = result.grant?.net?.client?.latency?.reuse_s ?? 0;
      if (measured && reuse > 0 && Number.isFinite(measured.samples)) {
        if (rttReuse.size >= RTT_REUSE_MAX) rttReuse.delete(rttReuse.keys().next().value);
        rttReuse.set(reuseKey, { rtt_ms: measured.rtt_ms, until: now + reuse });
      }
      return result;
    }
    const needed = rttChallengeNeeded(auth.payload.grants, result.reasons, Number.isFinite(measured?.samples) ? measured : null);
    if (!needed) return result;
    const nonce = await rtt.issue({ ...bind, samples: Number.isFinite(measured?.samples) ? measured.samples : 0, best_ms: measured?.rtt_ms });
    return { ...result, status: 401, code: 'use_dpop_nonce', dpop_nonce: nonce, rtt: needed, headers: { 'WWW-Authenticate': 'DPoP error="use_dpop_nonce", algs="ES256"', 'DPoP-Nonce': nonce } };
  }

  /** Which of these actions does a verified credential allow right now (offline checks only)? */
  function allowedActions(payload, actions, { request, proof, location, confirmation } = {}) {
    return actions.filter(action => decide(payload, { action, location }, { request, proof, confirmation }).allow);
  }

  /**
   * Evaluate grants for an already-verified payload (and its verified confirmation, if any).
   * `resolved` holds what the verifier looked up for net (spec/evaluation.md §3.10), e.g. { dns }.
   */
  function decide(payload, check, { request, proof, confirmation, resolved, clientCert } = {}) {
    const location = { network: check.location?.network ?? (request ? where(request) : undefined), device: check.location?.device ?? proof?.loc };
    // OA10 §13.2: ChatGPT workspace metadata is trusted only on mTLS CA-bound connector calls.
    const workspace = (payload.svc === 'connector' && !clientCert?.verified) ? undefined : check.chatgpt_workspace;
    const result = evaluateGrants(payload.grants, { now: clock(), action: check.action, resource: check.resource, location, online: false, attestation: payload.device?.attestation, confirmation: confirmation ?? undefined, policy: catalog.get(check.action), ...(workspace !== undefined ? { chatgpt_workspace: workspace } : {}), ...resolved });
    return {
      allow: result.allow, status: result.allow ? 200 : 403, code: result.allow ? 'ok' : result.online_required ? 'online_required' : 'forbidden',
      reasons: result.reasons, grant_index: result.grant_index, grant: result.grant, caveats: result.caveats, online_required: result.online_required,
      credential: payload, device: payload.sub, account: payload.acct, credential_id: payload.cid
    };
  }

  /**
   * Ask devicebasedauth.org (metered; billed to your audience account). Needed for grants with
   * usage limits, step-up or require.online, and for instant revocation. `check.body_sha256`
   * (base64url SHA-256 of the body) binds a gate request to this exact request; webhook gates are
   * told it.
   */
  async function verifyOnline(request, check) {
    if (!options.online?.apiKey) throw new Error('verifyOnline needs options.online.apiKey');
    const found = credentialFromRequest(request);
    if (!found) return { allow: false, status: 401, code: 'credential_required', reasons: [] };
    const endpoint = check.service_circle?.mode === 'bind' ? 'service-circles/bind' : 'authorize';
    return askIssuer(endpoint, { credential: found.credential, proof: found.proof, request: { method: request.method, url: request.url, ...(check.body_sha256 ? { body_sha256: check.body_sha256 } : {}) }, action: check.action, resource: check.resource, ...(check.service_circle ? { service_circle: check.service_circle } : {}), ...(routeFromHeaders(request.headers) ? { route: routeFromHeaders(request.headers) } : {}), context: { network: check.location?.network ?? where(request) } });
  }

  async function askIssuer(endpoint, question) {
    if (!options.online?.apiKey) throw new Error('Online checks need options.online.apiKey');
    const response = await fetcher(`${issuer}/api/v1/${endpoint}`, {
      method: 'POST', headers: { Authorization: `ApiKey ${options.online.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...question, audience })
    });
    const body = await response.json();
    if (!response.ok) return { allow: false, status: response.status === 402 ? 503 : response.status, code: body.code, message: body.error, reasons: [] };
    return { ...body, status: body.allow ? 200 : 403 };
  }

  // Messages live longer than proofs, so they are remembered longer, in a cache of their own.
  const messages = messageVerifier({ audience, names: options.names, clock, verify, confirm, lookUp, decide, status: failureStatus, authorizeOnline: question => askIssuer('authorize', question),
    replay: options.messageReplay === false ? null : options.messageReplay || options.replay?.forMessages?.() || new ReplayCache(MESSAGE_REPLAY_TTL) });

  /**
   * Verify a webhook body from devicebasedauth.org (spec/events.md) and apply it: a
   * credentials.revoked event marks those credentials revoked in this verifier at once.
   * Returns { ok: true, type, payload, duplicate } or { ok: false, status, code, message }.
   * Answer the webhook with 2xx when ok, else with the returned status.
   */
  async function handleEvent(body) {
    const now = clock();
    for (const [key, exp] of pushedRevocations) if (exp + CLOCK_SKEW < now) pushedRevocations.delete(key);
    for (const [key, at] of seenEvents) if (at < now - 3600) seenEvents.delete(key);
    let result;
    try {
      try { result = await verifyEvent(body, { jwks: await jwks(), issuer, audience, now }); }
      catch (error) {
        if (error.code !== 'unknown_kid') throw error;
        result = await verifyEvent(body, { jwks: await jwks(true), issuer, audience, now });
      }
    } catch (error) {
      if (error instanceof VerificationError) return { ok: false, status: error.code === 'jwks_unavailable' ? 503 : 400, code: error.code, message: error.message };
      throw error;
    }
    const { payload } = result;
    const duplicate = seenEvents.has(payload.jti);
    seenEvents.set(payload.jti, now);
    if (payload.type === 'credentials.revoked') {
      for (const c of payload.credentials) pushedRevocations.set(`${c.status.uri}#${c.status.idx}`, c.exp);
    }
    return { ok: true, type: payload.type, payload, duplicate };
  }

  return { jwks, verify, verifyStatement, ...messages, lookUp, readRole, isRevoked, loadCatalog, handleEvent, authenticateRequest, verifyRequest, allowedActions, verifyOnline, decide, issuer, audience };
}
