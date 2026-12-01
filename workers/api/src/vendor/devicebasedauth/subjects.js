/**
 * Subject claims (STATUS B17 VX7, spec/credential.md §3b): a grant may ask, with
 * `require.subject: ["github", …]`, that the credential carry the owner's linked identity at that
 * vendor as `sub_<provider>: { instance, id, … }`, so an audience can tell offline which GitHub
 * user (Entra user, Google account, …) owns the device. devicebasedauth.org fills the claims from
 * the account's linked identities at issuance, which the owner approves; a credential carries a
 * `sub_<provider>` claim if and only if one of its grants asks for it.
 */

/** Providers a grant may ask for, in the order claims are checked (the VX1 registry ids). */
export const SUBJECT_PROVIDERS = Object.freeze(['github', 'microsoft', 'google', 'anthropic', 'openai']);
const NAMES = Object.freeze({ github: 'GitHub', microsoft: 'Microsoft', google: 'Google', anthropic: 'Claude', openai: 'OpenAI' });
const MAX_MEMBER = 255;
const MAX_MEMBERS = 8;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isShortString = value => typeof value === 'string' && value.length >= 1 && value.length <= MAX_MEMBER;

/** Append validation errors for a grant's `require.subject`. */
export function validateSubjectRequirement(require, path, errors) {
  const value = require.subject;
  if (value === undefined) return;
  if (!(Array.isArray(value) && value.length >= 1 && value.every(p => typeof p === 'string' && SUBJECT_PROVIDERS.includes(p)) && new Set(value).size === value.length)) {
    errors.push(`${path}.subject must list distinct providers from ${SUBJECT_PROVIDERS.join(', ')}`);
  }
}

/** The providers any of these grants ask for, in SUBJECT_PROVIDERS order. */
export function requestedSubjects(grants) {
  const asked = new Set();
  if (Array.isArray(grants)) for (const g of grants) if (Array.isArray(g?.require?.subject)) for (const p of g.require.subject) asked.add(p);
  return SUBJECT_PROVIDERS.filter(p => asked.has(p));
}

/**
 * Structural checks of a payload's `sub_<provider>` claims against its grants: each asked-for
 * provider has an object claim with string `instance` and `id` (1–255 characters) and at most
 * eight members, all strings of that length; a claim no grant asks for is an error. Claims named
 * `sub_` + something else are ignored.
 */
export function validateSubjectClaims(payload, errors) {
  const asked = requestedSubjects(payload.grants);
  for (const provider of SUBJECT_PROVIDERS) {
    const key = `sub_${provider}`; const claim = payload[key];
    if (!asked.includes(provider)) { if (claim !== undefined) errors.push(`${key} is present but no grant asks for it`); continue; }
    const members = isObject(claim) ? Object.values(claim) : [];
    if (!isObject(claim) || !isShortString(claim.instance) || !isShortString(claim.id) || members.length > MAX_MEMBERS || !members.every(isShortString)) errors.push(`${key} is missing or malformed`);
  }
}

/** The `sub_<provider>` claims a credential's grants ask for, from verified payload claims. */
export function subjectClaims(payload) {
  return Object.fromEntries(requestedSubjects(payload?.grants).filter(p => isObject(payload[`sub_${p}`])).map(p => [p, payload[`sub_${p}`]]));
}

/** Plain English for describeGrant. */
export function describeSubjectRequirement(require) {
  const asked = Array.isArray(require?.subject) ? SUBJECT_PROVIDERS.filter(p => require.subject.includes(p)) : [];
  if (!asked.length) return [];
  const names = asked.map(p => NAMES[p]);
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return [`showing the site the owner's linked ${joined} account${names.length > 1 ? 's' : ''}`];
}
