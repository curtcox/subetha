/**
 * A caching verifier for relying parties. Verifies credentials offline with the issuer's
 * JWKS and status lists (both CDN-served and cached here), and optionally online.
 */
import { decodeJws } from './jose.js';
import { verifyCredential, verifyProof, verifyConfirmation, ReplayCache, VerificationError, DEFAULT_ISSUER } from './credential.js';
import { evaluateGrants } from './grants.js';
import { ACCOUNT_ID } from './grantors.js';
import { verifyStatement as checkStatement } from './statement.js';
import { MESSAGE_REPLAY_TTL, messageVerifier } from './message.js';
import { routeFromHeaders } from './route.js';
import { clientCertFromRequest, clientCertMatchesCa } from './client-cert.js';
import { credentialFromRequest, networkLocation } from './verifier-request.js';
import { createAudienceRecord, createEventReceiver, createIssuerKeys, createRevocations } from './verifier-issuer.js';
import { checkRoute, createLookups, createTiming } from './verifier-lookups.js';

export { credentialFromRequest, networkLocation } from './verifier-request.js';

/**
 * Whether a verified credential is a workload's (spec/credential.md §6c): it carries the issuer's
 * `wl` claim, or names its device kind `workload`.
 */
export function isWorkload(payload) {
  return Boolean(payload && ((payload.wl && typeof payload.wl === 'object') || payload.device?.kind === 'workload'));
}

const UNAVAILABLE = ['jwks_unavailable', 'status_unavailable', 'catalog_unavailable'];
const failureStatus = code => UNAVAILABLE.includes(code) ? 503 : code === 'grantor_not_accepted' ? 403 : 401;
const refuse = (status, code, message) => ({ ok: false, status, code, ...(message ? { message } : {}) });

/** What every part of a verifier shares: options with their defaults, the clock, and the issuer's documents. */
function verifierContext(options) {
  const { audience, accounts } = options;
  if (!audience) throw new Error('createVerifier needs an audience');
  if (accounts !== undefined && !(Array.isArray(accounts) && accounts.length && accounts.every(a => typeof a === 'string' && ACCOUNT_ID.test(a)))) throw new Error('accounts must be a non-empty list of account ids');
  const base = {
    options, audience, issuer: options.issuer || DEFAULT_ISSUER,
    fetcher: options.fetch || ((...args) => globalThis.fetch(...args)),
    clock: options.now || (() => Math.floor(Date.now() / 1000)),
    backoff: options.failureBackoff ?? 30
  };
  const ttl = options.jwksTtl ?? 3600;
  const keys = createIssuerKeys({ ...base, ttl, cooldown: options.jwksCooldown ?? 30 });
  return {
    ...base, ...keys,
    replay: options.replay === false ? null : options.replay || new ReplayCache(),
    where: request => networkLocation(request, { trustProxyHeaders: options.trustProxyHeaders === true }),
    revocations: createRevocations({ ...base, jwks: keys.jwks, ttl: options.statusTtl ?? 300 }),
    record: createAudienceRecord({ ...base, ttl, catalog: options.catalog, accounts })
  };
}

/** Verify credentials and what is presented with them: { verify, verifyStatement, confirm }. */
function credentialChecks({ issuer, audience, clock, withKeys, revocations, record }) {
  /** Verify signature, claims and revocation. */
  async function verify(credential, { typ = 'device', aud = audience } = {}) {
    // Reject malformed input before any network fetch.
    try { decodeJws(credential); } catch { throw new VerificationError('invalid_format', 'Not a compact JWS'); }
    const result = await withKeys(jwks => verifyCredential(credential, { jwks, issuer, audience: aud, now: clock(), typ }));
    if (await revocations.isRevoked(result.payload)) throw new VerificationError('revoked', 'Credential has been revoked');
    if (aud === audience) await record.checkGrantor(result.payload);
    return result;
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
    try { return (await withKeys(jwks => verifyConfirmation(jws, { jwks, issuer, credential, audience }))).payload; }
    catch (error) { throw new VerificationError(`confirmation_${error.code}`, error.message); }
  }
  return { verify, verifyStatement, confirm };
}

/** The refusal of a kind of credential this site does not take, or null. */
function kindRefusal(kind, options) {
  if (kind === 'access' && options.acceptAccessTokens === false) return refuse(401, 'access_tokens_not_accepted');
  if (kind === 'connector' && options.acceptConnectorTokens !== true) return refuse(401, 'connector_tokens_not_accepted');
  return null;
}

/** CA-bound connector tokens (VX6/OA1 §6.3) need a verified client certificate chained to cnf.ca: { cert } or { refusal }. */
function checkClientCert(kind, payload, request, given) {
  if (kind !== 'connector' || payload.cnf?.ca === undefined) return { cert: null };
  const cert = given ?? clientCertFromRequest(request);
  if (!cert || cert.verified !== true) return { refusal: refuse(401, 'client_certificate_required', 'This connector token requires a verified mTLS client certificate') };
  if (!clientCertMatchesCa(cert, payload.cnf.ca)) return { refusal: refuse(401, 'client_certificate_mismatch', 'Client certificate was not issued by the required CA') };
  return { cert };
}

/** The verifier's authenticateRequest. */
function requestAuthenticator({ options, clock, replay, record }, { verify, confirm }) {
  async function authenticate(request, { kind, credential, proof: jws }, clientCert) {
    const refusal = kindRefusal(kind, options);
    if (refusal) return refusal;
    const { payload } = await verify(credential, { typ: kind });
    if (options.refuseWorkloads === true && isWorkload(payload)) return refuse(403, 'workload_not_accepted');
    const checked = checkClientCert(kind, payload, request, clientCert);
    if (checked.refusal) return checked.refusal;
    await record.loadCatalog();
    const authenticated = { ok: true, kind, payload, proof: null, confirmation: null, credential, clientCert: checked.cert };
    if (kind !== 'device') return authenticated;
    if (!jws) return refuse(401, 'proof_required');
    authenticated.proof = await verifyProof(jws, { method: request.method, url: request.url, credential, jkt: payload.cnf.jkt, now: clock(), replay });
    // A confirmation that does not verify is refused rather than ignored: it was presented as
    // this credential's and is not (spec/credential.md §9).
    const confirmation = request.headers.get('DBA-Confirmation');
    if (confirmation) authenticated.confirmation = await confirm(confirmation.trim(), payload);
    return authenticated;
  }

  /**
   * Verify an incoming request's credential (and proof) without deciding an action yet.
   * Returns { ok: true, kind, payload, proof } or { ok: false, status, code, message }.
   */
  return async function authenticateRequest(request, { clientCert } = {}) {
    const found = credentialFromRequest(request);
    if (!found) return refuse(401, 'credential_required');
    try { return await authenticate(request, found, clientCert); }
    catch (error) {
      if (error instanceof VerificationError) return { ok: false, status: failureStatus(error.code), code: error.code, message: error.message };
      throw error;
    }
  };
}

/** Offline decisions for verified payloads: { decide, allowedActions }. */
function decisions({ clock, where, record }) {
  /**
   * Evaluate grants for an already-verified payload (and its verified confirmation, if any).
   * `resolved` holds what the verifier looked up for net (spec/evaluation.md §3.10), e.g. { dns }.
   */
  function decide(payload, check, { request, proof, confirmation, resolved, clientCert } = {}) {
    const location = { network: check.location?.network ?? (request ? where(request) : undefined), device: check.location?.device ?? proof?.loc };
    // OA10 §13.2: ChatGPT workspace metadata is trusted only on mTLS CA-bound connector calls.
    const workspace = (payload.svc === 'connector' && !clientCert?.verified) ? undefined : check.chatgpt_workspace;
    const result = evaluateGrants(payload.grants, { now: clock(), action: check.action, resource: check.resource, location, online: false, attestation: payload.device?.attestation, confirmation: confirmation ?? undefined, policy: record.policy(check.action), ...(workspace !== undefined ? { chatgpt_workspace: workspace } : {}), ...resolved });
    return {
      allow: result.allow, status: result.allow ? 200 : 403, code: result.allow ? 'ok' : result.online_required ? 'online_required' : 'forbidden',
      reasons: result.reasons, grant_index: result.grant_index, grant: result.grant, caveats: result.caveats, online_required: result.online_required,
      credential: payload, device: payload.sub, account: payload.acct, credential_id: payload.cid
    };
  }

  /** Which of these actions does a verified credential allow right now (offline checks only)? */
  function allowedActions(payload, actions, { request, proof, location, confirmation } = {}) {
    return actions.filter(action => decide(payload, { action, location }, { request, proof, confirmation }).allow);
  }
  return { decide, allowedActions };
}

/** Questions for devicebasedauth.org itself: { askIssuer, verifyOnline }. */
function onlineChecks({ options, issuer, audience, fetcher, where }) {
  async function askIssuer(endpoint, question) {
    if (!options.online?.apiKey) throw new Error('Online checks need options.online.apiKey');
    const response = await fetcher(`${issuer}/api/v1/${endpoint}`, {
      method: 'POST', headers: { Authorization: `ApiKey ${options.online.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...question, audience })
    });
    const body = await response.json();
    if (!response.ok) return { allow: false, status: response.status === 402 ? 503 : response.status, code: body.code, message: body.error, reasons: [] };
    // An issuer that does not know extra_gates would allow without asking for them.
    if (body.allow && question.extra_gates && body.extra_gates?.length !== question.extra_gates.length) return { allow: false, status: 503, code: 'extra_gates_ignored', message: 'The issuer did not say that it applied extra_gates', reasons: [] };
    return { ...body, status: body.allow ? 200 : 403 };
  }

  /**
   * Ask devicebasedauth.org (metered; billed to your audience account). Needed for grants with
   * usage limits, step-up or require.online, and for instant revocation. `check.body_sha256`
   * (base64url SHA-256 of the body) binds a gate request to this exact request; webhook gates are
   * told it. `check.extra_gates` asks for more proof of this one request (spec/credential.md §8):
   * write it in your code, never take it from what the device sent.
   */
  async function verifyOnline(request, check) {
    if (!options.online?.apiKey) throw new Error('verifyOnline needs options.online.apiKey');
    const found = credentialFromRequest(request);
    if (!found) return { allow: false, status: 401, code: 'credential_required', reasons: [] };
    const route = routeFromHeaders(request.headers);
    return askIssuer(check.service_circle?.mode === 'bind' ? 'service-circles/bind' : 'authorize', {
      credential: found.credential, proof: found.proof, action: check.action, resource: check.resource,
      request: { method: request.method, url: request.url, ...(check.body_sha256 ? { body_sha256: check.body_sha256 } : {}) },
      ...(check.service_circle ? { service_circle: check.service_circle } : {}), ...(check.extra_gates ? { extra_gates: check.extra_gates } : {}), ...(route ? { route } : {}),
      context: { network: check.location?.network ?? where(request) }
    });
  }
  return { askIssuer, verifyOnline };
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
export function createVerifier(options = {}) {
  const context = verifierContext(options);
  const { audience, issuer, clock, jwks, where, record, revocations } = context;
  const credentials = credentialChecks(context);
  const { verify, verifyStatement, confirm } = credentials;
  const authenticateRequest = requestAuthenticator(context, credentials);
  const { lookUp, readRole } = createLookups(context);
  const { decide, allowedActions } = decisions(context);
  const { askIssuer, verifyOnline } = onlineChecks(context);
  const decideTimed = options.rtt ? createTiming(options.rtt, clock) : null;

  /**
   * Verify an incoming request end to end and decide one action.
   * check: { action, resource, location: { network, device }, clientCert?, chatgpt_workspace? }
   * Returns { allow, status, code, reasons, credential, device, account, grant, caveats, online_required }.
   */
  async function verifyRequest(request, check) {
    const auth = await authenticateRequest(request, { clientCert: check?.clientCert });
    if (!auth.ok) return { allow: false, status: auth.status, code: auth.code, message: auth.message, reasons: [] };
    const { payload, proof, confirmation, clientCert } = auth;
    const network = check.location?.network ?? where(request);
    const resolved = { ...await lookUp(payload), ...await checkRoute(auth, request, { peer: network?.ip, audience, now: clock(), verify, relayAudience: options.relayAudience || undefined }) };
    const evidence = { request, proof, confirmation, resolved, clientCert };
    if (!decideTimed || auth.kind !== 'device') return decide(payload, check, evidence);
    return decideTimed(auth, network ?? {}, timed => decide(payload, timed ? { ...check, location: { ...check.location, network: timed } } : check, evidence));
  }

  // Messages live longer than proofs, so they are remembered longer, in a cache of their own.
  const messages = messageVerifier({ audience, names: options.names, clock, verify, confirm, lookUp, decide, status: failureStatus, authorizeOnline: question => askIssuer('authorize', question),
    replay: options.messageReplay === false ? null : options.messageReplay || options.replay?.forMessages?.() || new ReplayCache(MESSAGE_REPLAY_TTL) });

  return {
    jwks, verify, verifyStatement, ...messages, lookUp, readRole, isRevoked: revocations.isRevoked, loadCatalog: record.loadCatalog,
    handleEvent: createEventReceiver(context), authenticateRequest, verifyRequest, allowedActions, verifyOnline, decide, issuer, audience
  };
}
