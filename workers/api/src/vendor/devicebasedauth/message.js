/**
 * Device messages (typ "dba-message+jwt", spec/messages.md): an authorization request signed by a
 * device's key that may travel through relays and queues. Whoever it names can check it without
 * trusting what carried it.
 */
import { b64u, decodeJws, publicJwk, signJws } from './jose.js';
import { verifyDeviceJws } from './device-jws.js';
import { CLOCK_SKEW, VerificationError } from './credential.js';
import { roleIdOf } from './roles.js';
import { DEVICE_KEY_ID, credentialDeviceKeyId } from './device-key.js';

export const MESSAGE_TYP = 'dba-message+jwt';
/** The longest life (exp - iat) of a message, in seconds. */
export const MESSAGE_MAX_LIFE = 600;
/** Largest message accepted, in characters of the compact JWS. */
export const MESSAGE_MAX_LENGTH = 16384;
/** How long a message id must be remembered: from CLOCK_SKEW before iat to CLOCK_SKEW after exp. */
export const MESSAGE_REPLAY_TTL = MESSAGE_MAX_LIFE + 2 * CLOCK_SKEW + 5;

const AUDIENCE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const SHA256 = /^[A-Za-z0-9_-]{43}$/;
const fail = (code, message) => { throw new VerificationError(code, message); };

/** Is this something a message can be addressed to: an audience, device:<dk_…> or role:<role_…>? */
export function isAddressee(to) {
  if (typeof to !== 'string') return false;
  return to.startsWith('device:') ? DEVICE_KEY_ID.test(to.slice(7)) : to.startsWith('role:') ? roleIdOf(to) !== null : AUDIENCE.test(to);
}

/** One action or address: 1 to 300 characters, without wildcards. */
const isExact = value => typeof value === 'string' && value !== '' && value.length <= 300 && !value.includes('*');
const isDigest = value => typeof value === 'string' && SHA256.test(value);

/** What a message's claims must be, in the order they are reported. */
const CLAIM_RULES = [
  [p => isExact(p.act), 'act must be one action, without wildcards'],
  [p => p.res === undefined || (typeof p.res === 'string' && p.res.length <= 1024), 'res must be a string of at most 1024 characters'],
  [p => p.via === undefined || isExact(p.via), 'via must be one address of 1 to 300 characters, without wildcards'],
  [p => isAddressee(p.to), 'to must be an audience, device:<dk_…> or role:<role_…>'],
  [p => Number.isSafeInteger(p.iat) && Number.isSafeInteger(p.exp), 'iat and exp must be NumericDates'],
  [p => p.exp > p.iat && p.exp - p.iat <= MESSAGE_MAX_LIFE, `exp must be 1 to ${MESSAGE_MAX_LIFE} seconds after iat`],
  [p => typeof p.jti === 'string' && p.jti.length >= 8 && p.jti.length <= 128, 'jti must have 8 to 128 characters'],
  [p => p.body_sha256 === undefined || (p.body === undefined && isDigest(p.body_sha256)), 'body_sha256 must be a base64url SHA-256, without body beside it']
];

/** Why a message's claims are malformed, or null. */
const claimsProblem = p => CLAIM_RULES.find(([holds]) => !holds(p))?.[1] ?? null;

/**
 * Sign a message with the device key of a credential.
 * options: { privateKey, publicJwk, credential (compact JWS or its payload), act, res, to, via (the one
 * address a carrier may publish it at on your account), body (any JSON value) or body_sha256, ttl (seconds, default and at most 600), now, jti }.
 * Throws an Error with code invalid_message.
 */
export async function createMessage({ privateKey, publicJwk: jwk, credential, act, res, to, via, body, body_sha256, ttl = MESSAGE_MAX_LIFE, now = Math.floor(Date.now() / 1000), jti = b64u(crypto.getRandomValues(new Uint8Array(16))) }) {
  const claims = typeof credential === 'string' ? decodeJws(credential).payload : credential;
  const refuse = message => { throw Object.assign(new Error(message), { code: 'invalid_message' }); };
  if (typeof claims?.cid !== 'string') refuse('A device credential is required');
  const payload = { act, ...(res === undefined ? {} : { res }), to, ...(via === undefined ? {} : { via }), iat: now, exp: now + ttl, jti, ...(body === undefined ? {} : { body }), ...(body_sha256 === undefined ? {} : { body_sha256 }) };
  const problem = claimsProblem(payload);
  if (problem) refuse(problem);
  const jws = await signJws({ typ: MESSAGE_TYP, cid: claims.cid, jwk: publicJwk(jwk) }, payload, privateKey);
  if (jws.length > MESSAGE_MAX_LENGTH) refuse(`A message may be at most ${MESSAGE_MAX_LENGTH} characters; send body_sha256 and the body beside it`);
  return jws;
}

/**
 * Verify a message against an already-verified device credential payload (signature, shape,
 * addressee and time; not the grants, and not whether it was seen before: createVerifier's
 * verifyMessage does all of it).
 * options: { credential (payload), names (what the receiver answers to: its audience, device:… and
 * role:… names), now }. Returns { header, payload }; throws VerificationError.
 */
export async function verifyMessage(jws, { credential, names, now = Math.floor(Date.now() / 1000) } = {}) {
  const { header, payload } = await verifyDeviceJws(jws, { typ: MESSAGE_TYP, credential, what: 'Message', invalid: 'invalid_message', maxLength: MESSAGE_MAX_LENGTH });
  const problem = claimsProblem(payload);
  if (problem) fail('invalid_message', problem);
  if (!Array.isArray(names) || !names.includes(payload.to)) fail('wrong_addressee', `Message is for ${payload.to}`);
  if (payload.iat > now + CLOCK_SKEW || payload.exp < now - CLOCK_SKEW) fail('stale_message', 'Message is not valid yet, or has expired');
  return { header, payload };
}

/**
 * createVerifier's verifyMessage (verifier.js). `verify` checks the credential with revocation,
 * `decide` evaluates its grants offline, `authorizeOnline` asks devicebasedauth.org.
 */
export function messageVerifier({ audience, names = [audience], replay, clock, verify, confirm, lookUp, decide, status, authorizeOnline }) {
  if (!Array.isArray(names) || !names.every(name => name === audience || (isAddressee(name) && /^(device|role):/.test(name)))) throw new Error('names must list the device:<dk_…> and role:<role_…> names this receiver answers to, and its audience only if it is that site');
  async function check(message, credential, confirmation) {
    const { payload } = await verify(credential);
    const checked = await verifyMessage(message, { credential: payload, names, now: clock() });
    return { payload, message: checked.payload, confirmation: confirmation ? await confirm(confirmation, payload) : null };
  }
  const described = (result, { payload, message }) => ({ ...result, claims: message, action: message.act, resource: message.res, from: credentialDeviceKeyId(payload) });
  const refused = (error) => {
    if (!(error instanceof VerificationError)) throw error;
    return { allow: false, status: status(error.code), code: error.code, message: error.message, reasons: [] };
  };
  return {
    async verifyMessage(message, credential, { confirmation } = {}) {
      try {
        const found = await check(message, credential, confirmation);
        const asked = { action: found.message.act, resource: found.message.res };
        const result = decide(found.payload, asked, { confirmation: found.confirmation, resolved: await lookUp(found.payload) });
        // Last, so a refused message can be sent on to verifyMessageOnline, and an accepted one is accepted once.
        if (result.allow && replay && !(await replay.check(`m:${found.payload.cnf.jkt}:${found.message.jti}`, clock()))) fail('replayed_message', 'Message was already used');
        return described(result, found);
      } catch (error) { return refused(error); }
    },
    async verifyMessageOnline(message, credential, { extra_gates } = {}) {
      try {
        const found = await check(message, credential);
        return described(await authorizeOnline({ credential, message, action: found.message.act, resource: found.message.res, ...(extra_gates ? { extra_gates } : {}) }), found);
      } catch (error) { return refused(error); }
    }
  };
}
