/**
 * Identity checks (spec/identity-checks.md): the question devicebasedauth.org asks someone who
 * knows a person, "is it really them who asks?", and the receipt their device signs when they
 * checked. The receipt is a device statement (statement.js) with a payload of its own, so that a
 * signature given for anything else can never pass for one.
 */
import { sha256b64u } from './jose.js';
import { VerificationError } from './credential.js';
import { createStatement, verifyStatement } from './statement.js';

/** `typ` in the payload of a receipt. */
export const IDENTITY_CHECK_TYP = 'dba-identity-check/1';
/** How somebody may have checked: face to face, or on a call they placed to a number they already had. */
export const IDENTITY_CHECK_METHODS = Object.freeze(['in_person', 'call_back']);
/** How long after it was made a check still counts, in seconds. */
export const IDENTITY_CHECK_TTL = 600;
/** Where receipts go: the audience of the statement. */
const AUDIENCE = 'devicebasedauth.org';
const QUESTION_DIGEST = 'dba-identity-question/1';
/** Every member of a question, in the order they are digested; `words` follows them. */
const QUESTION_MEMBERS = ['request', 'entry', 'binding', 'person', 'purpose', 'action', 'resource', 'audience', 'device_name'];
const RECEIPT_CLAIMS = ['typ', 'question', 'answer', 'request', 'request_sha256', 'method', 'at', 'aud', 'iat'];

const fail = (code, message) => { throw new VerificationError(code, message); };

/**
 * The digest a receipt signs: base64url SHA-256 of a JSON array of strings, with an empty string
 * for a member that is null or missing.
 * @param {{ request: string, entry: number, binding: string, person: string, purpose: string, action: string, resource: string | null, audience: string, device_name: string | null, words: string[] }} question
 * @returns {Promise<string>}
 */
export const identityQuestionDigest = question => sha256b64u(JSON.stringify([QUESTION_DIGEST, ...QUESTION_MEMBERS.map(name => String(question[name] ?? '')), ...question.words]));

/**
 * The payload of a receipt for "I checked, it is them", to be signed as a statement for
 * devicebasedauth.org (createStatement, or the browser SDK's signStatement).
 * @param {object} question the invite's `identity_check.question`, as shown to whoever checked
 * @param {{ method: 'in_person' | 'call_back', at?: number }} how how they checked, and when (seconds)
 */
export async function identityReceiptPayload(question, { method, at = Math.floor(Date.now() / 1000) }) {
  if (!IDENTITY_CHECK_METHODS.includes(method)) throw Object.assign(new Error(`method must be one of ${IDENTITY_CHECK_METHODS.join(', ')}`), { code: 'invalid_payload' });
  return { typ: IDENTITY_CHECK_TYP, question: 'is_it_them', answer: 'yes', request: question.request, request_sha256: await identityQuestionDigest(question), method, at };
}

/**
 * Sign a receipt with the device key of a credential.
 * @param {{ privateKey: CryptoKey | object, publicJwk: object, credential: string | object, question: object, method: 'in_person' | 'call_back', at?: number, now?: number }} options
 * @returns {Promise<string>} the compact JWS to send as `receipt`
 */
export async function createIdentityReceipt({ question, method, at, now = Math.floor(Date.now() / 1000), ...signer }) {
  return createStatement({ ...signer, aud: AUDIENCE, payload: await identityReceiptPayload(question, { method, at: at ?? now }), now });
}

/** The claims of a receipt, or what is wrong with them. */
function checkClaims(payload, now) {
  if (payload.typ !== IDENTITY_CHECK_TYP) fail('wrong_type', `Expected a payload with typ ${IDENTITY_CHECK_TYP}`);
  const other = Object.keys(payload).filter(claim => !RECEIPT_CLAIMS.includes(claim));
  if (other.length) fail('invalid_receipt', `A receipt may hold only ${RECEIPT_CLAIMS.join(', ')}`);
  if (payload.question !== 'is_it_them' || payload.answer !== 'yes') fail('invalid_receipt', 'A receipt answers "is_it_them" with "yes"');
  if (!IDENTITY_CHECK_METHODS.includes(payload.method)) fail('invalid_receipt', `method must be one of ${IDENTITY_CHECK_METHODS.join(', ')}`);
  if (!Number.isSafeInteger(payload.at) || payload.at > payload.iat) fail('invalid_receipt', 'at must be when they checked, in seconds, and not after iat');
  if (payload.at <= now - IDENTITY_CHECK_TTL) fail('identity_check_expired', 'This check is over ten minutes old: check again');
}

/**
 * Check a receipt against the already-verified credential of the device that signed it.
 * @param {string} jws the compact JWS
 * @param {{ credential: object, request: string, digest: string, now?: number }} expected the
 *   credential's payload; the gate request and the digest of the question it must be about
 * @returns {Promise<{ method: string, at: number }>}
 * @throws {VerificationError} a code of verifyStatement, wrong_type, invalid_receipt,
 *   identity_check_expired or wrong_request
 */
export async function verifyIdentityReceipt(jws, { credential, request, digest, now = Math.floor(Date.now() / 1000) }) {
  const { payload } = await verifyStatement(jws, { credential, audience: AUDIENCE, now });
  checkClaims(payload, now);
  if (payload.request !== request || payload.request_sha256 !== digest) fail('wrong_request', 'This receipt is about another request, or about one that said something else');
  return { method: payload.method, at: payload.at };
}
