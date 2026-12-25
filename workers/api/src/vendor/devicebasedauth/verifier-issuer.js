/**
 * What a verifier reads from the issuer and keeps: its signing keys, revocations (status lists, and
 * those pushed by webhook) and the audience's public record. Used by createVerifier (verifier.js).
 */
import { verifyJws } from './jose.js';
import { VerificationError, STATUS_LIST_TYP, CLOCK_SKEW } from './credential.js';
import { grantorAccounts } from './grantors.js';
import { decodeStatusList, getBit } from './status-list.js';
import { verifyEvent } from './events.js';

const EVENT_MEMORY_S = 3600;

async function tryFetch(fetcher, url, init) {
  try { return await fetcher(url, init); } catch (error) { return { ok: false, status: error.message }; }
}

/**
 * One document fetched from the issuer and cached for `ttl` seconds. While the issuer is
 * unreachable it fails fast for `backoff` seconds instead of fetching on every request, answering
 * with the copy it has, if any. `load` resolves to { value } or { problem }. The function returned
 * takes `force` to refetch, at most once per `cooldown`.
 */
function cachedDocument({ clock, ttl, backoff, cooldown = 0, code, load }) {
  let copy = null; let failure = null;
  return async (force = false) => {
    const now = clock();
    if (copy && (force ? copy.fetched + cooldown > now : copy.expires > now)) return copy.value;
    if (!failure || failure.until <= now) {
      const { value, problem } = await load();
      if (!problem) { failure = null; copy = { value, expires: now + ttl, fetched: now }; return value; }
      failure = { until: now + backoff, message: problem };
    }
    if (copy) return copy.value;
    throw new VerificationError(code, failure.message);
  };
}

/** The issuer's signing keys: { jwks(force), withKeys(check) }. */
export function createIssuerKeys({ issuer, fetcher, clock, ttl, cooldown, backoff }) {
  const jwks = cachedDocument({
    clock, ttl, backoff, cooldown, code: 'jwks_unavailable',
    async load() {
      const response = await tryFetch(fetcher, `${issuer}/.well-known/jwks.json`);
      return response.ok ? { value: await response.json() } : { problem: `JWKS fetch failed (${response.status})` };
    }
  });
  /**
   * Run `check` with the keys, and once more with fresh ones for an unknown kid: a new key may be
   * out. The cooldown bounds those refetches, since anyone can send a made-up kid.
   */
  async function withKeys(check) {
    const keys = await jwks();
    try { return await check(keys); }
    catch (error) {
      if (error.code !== 'unknown_kid') throw error;
      return check(await jwks(true));
    }
  }
  return { jwks, withKeys };
}

/** Bitwise OR of two status lists (the longer length). */
function unionBits(a, b) {
  const out = new Uint8Array(Math.max(a.length, b.length));
  out.set(a.length >= b.length ? a : b);
  const shorter = a.length >= b.length ? b : a;
  for (let i = 0; i < shorter.length; i++) out[i] |= shorter[i];
  return out;
}

const unavailable = message => new VerificationError('status_unavailable', message);

/** A fetched status list's payload, checked: signed by the issuer, for this URI, and not expired. */
async function verifyStatusList(jws, uri, { issuer, keys, now }) {
  let decoded = null; let kid;
  try { kid = JSON.parse(atob(jws.split('.')[0].replaceAll('-', '+').replaceAll('_', '/'))).kid; } catch { /* handled below */ }
  const key = keys.keys?.find(k => k.kid === kid);
  if (key) { try { decoded = await verifyJws(jws, key); } catch { decoded = null; } }
  if (!decoded || decoded.header.typ !== STATUS_LIST_TYP || decoded.payload.sub !== uri || decoded.payload.iss !== issuer) throw unavailable('Status list did not verify');
  if (!Number.isSafeInteger(decoded.payload.exp)) throw unavailable('Status list has no expiry');
  if (decoded.payload.exp < now - CLOCK_SKEW) throw unavailable('Status list has expired');
  return decoded.payload;
}

/** Revocations: { isRevoked(payload), revoke(status, exp), prune(now) }. */
export function createRevocations({ issuer, fetcher, clock, jwks, ttl, backoff }) {
  const lists = new Map(); const failures = new Map();
  // Revocations pushed by webhook (handleEvent): "uri#idx" -> credential exp. Checked before the
  // cached status list, so a pushed revocation takes effect before the list's TTL runs out.
  const pushed = new Map();

  async function statusBytes(uri) {
    const now = clock(); const cached = lists.get(uri);
    if (cached && cached.expires > now) return cached.bytes;
    const failed = failures.get(uri);
    if (failed && failed.until > now) throw unavailable(failed.message);
    const response = await tryFetch(fetcher, uri, { headers: { Accept: 'application/statuslist+jwt' } });
    if (!response.ok) {
      const message = `Status list fetch failed (${response.status})`;
      failures.set(uri, { until: now + backoff, message });
      throw unavailable(message);
    }
    failures.delete(uri);
    const list = await verifyStatusList((await response.text()).trim(), uri, { issuer, keys: await jwks(), now });
    let bytes;
    try { bytes = await decodeStatusList(list.status_list); } catch { throw unavailable('Status list could not be decoded'); }
    // The issuer never clears a bit (indexes are not reused), so every bit seen set stays set: an
    // older copy from a stale cache cannot bring a revoked credential back (spec/credential.md §7).
    if (cached) bytes = unionBits(bytes, cached.bytes);
    lists.set(uri, { bytes, expires: now + Math.min(ttl, Number.isSafeInteger(list.ttl) ? list.ttl : ttl) });
    return bytes;
  }

  return {
    /** Is the credential revoked? (true / false; throws status_unavailable when unknown) */
    async isRevoked(payload) {
      const { idx, uri } = payload.status.status_list;
      return pushed.has(`${uri}#${idx}`) || getBit(await statusBytes(uri), idx) === 1;
    },
    revoke({ uri, idx }, exp) { pushed.set(`${uri}#${idx}`, exp); },
    prune(now) { for (const [key, exp] of pushed) if (exp + CLOCK_SKEW < now) pushed.delete(key); }
  };
}

/**
 * The audience's catalog and the accounts whose credentials it accepts (DP1). `catalog` true
 * fetches the audience's public record from the issuer; a list is used as given.
 * { loadCatalog(), policy(action), checkGrantor(payload) }
 */
export function createAudienceRecord({ issuer, audience, fetcher, clock, ttl, backoff, catalog, accounts }) {
  const byAction = entries => new Map(entries.map(entry => [entry.action, entry]));
  // `grantors`: the record's grantable_by; null accepts any account.
  let current = { catalog: byAction(Array.isArray(catalog) ? catalog : []), grantors: null };
  // A stale copy is better than none: policies only ever tighten what the grants allow.
  const fetchRecord = cachedDocument({
    clock, ttl, backoff, code: 'catalog_unavailable',
    async load() {
      const response = await tryFetch(fetcher, `${issuer}/api/v1/audiences/${encodeURIComponent(audience)}`);
      const record = response.ok ? await response.json().catch(() => null) : null;
      if (!record || record.name !== audience || !Array.isArray(record.catalog)) return { problem: `Audience catalog fetch failed (${response.status})` };
      return { value: { catalog: byAction(record.catalog), grantors: grantorAccounts(record) } };
    }
  });

  /** Load the audience's catalog when it is fetched (throws catalog_unavailable). */
  async function loadCatalog() {
    if (catalog === true) current = await fetchRecord();
    return current.catalog;
  }

  /** Refuse credentials from issuing accounts this audience does not accept (DP1). */
  async function checkGrantor(payload) {
    await loadCatalog();
    if ([accounts, current.grantors].some(accepted => accepted && !accepted.includes(payload.acct))) {
      throw new VerificationError('grantor_not_accepted', `Credentials for ${audience} are accepted only from accounts its owner chose`);
    }
  }
  return { loadCatalog, checkGrantor, policy: action => current.catalog.get(action) };
}

/** Takes the issuer's webhooks (spec/events.md): the verifier's handleEvent. */
export function createEventReceiver({ issuer, audience, clock, withKeys, revocations }) {
  const seen = new Map();
  /**
   * Verify a webhook body from devicebasedauth.org (spec/events.md) and apply it: a
   * credentials.revoked event marks those credentials revoked in this verifier at once.
   * Returns { ok: true, type, payload, duplicate } or { ok: false, status, code, message }.
   * Answer the webhook with 2xx when ok, else with the returned status.
   */
  return async function handleEvent(body) {
    const now = clock();
    revocations.prune(now);
    for (const [key, at] of seen) if (at < now - EVENT_MEMORY_S) seen.delete(key);
    let payload;
    try { ({ payload } = await withKeys(jwks => verifyEvent(body, { jwks, issuer, audience, now }))); }
    catch (error) {
      if (error instanceof VerificationError) return { ok: false, status: error.code === 'jwks_unavailable' ? 503 : 400, code: error.code, message: error.message };
      throw error;
    }
    const duplicate = seen.has(payload.jti);
    seen.set(payload.jti, now);
    if (payload.type === 'credentials.revoked') for (const c of payload.credentials) revocations.revoke(c.status, c.exp);
    return { ok: true, type: payload.type, payload, duplicate };
  };
}
