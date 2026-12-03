/**
 * Organisation requirements in grants (STATUS B17 VX7, spec/evaluation.md §3.6a): `require.github`,
 * `require.entra`, `require.google`, `require.claude_org` and `require.openai_org`. One evaluator
 * for all five: a grant counts only while the account's linked identity at that vendor is a member
 * of the organisation (and group, and role, when named).
 *
 * Only devicebasedauth.org knows memberships (its cache, fed by each vendor's adapter), so online it
 * passes them as `context.memberships`; offline the grant is online-only, unless the device presents
 * a current confirmation with `orgs: true`, which devicebasedauth.org signs only after checking
 * every organisation requirement of the credential.
 */

const DIGITS = /^[1-9][0-9]{0,19}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHATGPT_WORKSPACE = /^[A-Za-z0-9._-]{4,128}$/;

/**
 * Each requirement's members: [name, pattern, what it must be]; the first names the organisation,
 * `group` and `role` the optional narrower ones.
 */
export const ORG_REQUIREMENTS = Object.freeze({
  github: { org: ['org_id', DIGITS, 'the numeric organisation id, as a string'], group: ['team_id', DIGITS, 'the numeric team id, as a string'], role: ['role', /^admin$/, '"admin"'], name: 'GitHub organisation' },
  entra: { org: ['tenant_id', UUID, 'the tenant id (a lowercase GUID)'], group: ['group_id', UUID, 'the group object id (a lowercase GUID)'], role: ['role', /^[A-Za-z0-9._-]{1,100}$/, 'an app role value'], name: 'Microsoft Entra tenant' },
  google: { org: ['customer_id', /^C[0-9a-z]{5,20}$/, 'the Workspace customer id (C…)'], group: ['group_id', /^[0-9a-z]{6,40}$/, 'the group id'], name: 'Google Workspace' },
  claude_org: { org: ['org_id', UUID, 'the Claude organisation id (a lowercase UUID)'], name: 'Claude organisation' },
  openai_org: { org: ['org_id', /^org-[A-Za-z0-9]{8,64}$/, 'the OpenAI organisation id (org-…)'], name: 'OpenAI organisation' }
});
export const ORG_REQUIRE_KEYS = Object.freeze(Object.keys(ORG_REQUIREMENTS));
// Confirmations get the same clock skew as credentials (spec/credential.md §9).
const SKEW = 60;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Append validation errors for the organisation requirements of a `require` object. */
export function validateOrgRequirements(require, path, errors) {
  for (const provider of ORG_REQUIRE_KEYS) {
    if (require[provider] === undefined) continue;
    const spec = ORG_REQUIREMENTS[provider]; const value = require[provider]; const where = `${path}.${provider}`;
    if (!isObject(value)) { errors.push(`${where} must be an object`); continue; }
    const members = [spec.org, spec.group, spec.role].filter(Boolean);
    for (const key of Object.keys(value)) if (!members.some(m => m[0] === key)) errors.push(`${where}.${key} is not a known member`);
    if (value[spec.org[0]] === undefined) errors.push(`${where}.${spec.org[0]} is required`);
    for (const [key, pattern, what] of members) if (value[key] !== undefined && !(typeof value[key] === 'string' && pattern.test(value[key]))) errors.push(`${where}.${key} must be ${what}`);
  }
}

/** A valid grant's organisation requirements as { provider, org, group?, role? }, in key order. */
export function orgRequirements(require) {
  if (!isObject(require)) return [];
  return ORG_REQUIRE_KEYS.filter(p => isObject(require[p])).map(provider => {
    const spec = ORG_REQUIREMENTS[provider]; const value = require[provider];
    return { provider, org: value[spec.org[0]], ...(spec.group && value[spec.group[0]] !== undefined ? { group: value[spec.group[0]] } : {}), ...(spec.role && value[spec.role[0]] !== undefined ? { role: value[spec.role[0]] } : {}) };
  });
}

/** Does one membership record satisfy one requirement? */
export function membershipSatisfies(record, requirement) {
  return isObject(record) && record.member === true && record.provider === requirement.provider && record.org === requirement.org
    && (record.group ?? null) === (requirement.group ?? null) && (requirement.role === undefined || record.role === requirement.role);
}

/**
 * Check a grant's organisation requirements: adds `org_membership_required` to `reasons` online
 * when a requirement has no satisfying membership, and `online.orgs` when no confirmation with
 * `orgs: true` covers them (which makes the grant online-only offline).
 */
export function checkOrgRequirements(require, context, reasons, online) {
  const required = orgRequirements(require);
  if (!required.length) return;
  const c = context.confirmation; const now = context.now;
  if (isObject(c) && c.orgs === true && Number.isSafeInteger(c.iat) && Number.isSafeInteger(c.exp) && now + SKEW >= c.iat && now - SKEW < c.exp) return;
  online.orgs = required;
  if (!context.online) return;
  const memberships = Array.isArray(context.memberships) ? context.memberships : [];
  if (!required.every(r => memberships.some(m => membershipSatisfies(m, r)))) reasons.push('org_membership_required');
}

/** Plain English for describeGrant. */
export function describeOrgRequirements(require) {
  return orgRequirements(require).map(r => `only while the owner's linked account is ${r.role ? `an ${r.role} of` : 'a member of'} ${ORG_REQUIREMENTS[r.provider].name} ${r.org}${r.group ? ` (group ${r.group})` : ''}`);
}

/** Validate `require.chatgpt_workspace` (OA10 §13.2): checked offline against mTLS-verified workspace metadata. */
export function validateWorkspaceRequirement(require, path, errors) {
  if (require.chatgpt_workspace === undefined) return;
  if (typeof require.chatgpt_workspace !== 'string' || !CHATGPT_WORKSPACE.test(require.chatgpt_workspace)) {
    errors.push(`${path}.chatgpt_workspace must be a ChatGPT workspace id (4–128 characters)`);
  }
}

/** Check `require.chatgpt_workspace` offline against `context.chatgpt_workspace`. */
export function checkWorkspaceRequirement(require, context, reasons) {
  if (require?.chatgpt_workspace === undefined) return;
  if (context.chatgpt_workspace !== require.chatgpt_workspace) reasons.push('chatgpt_workspace_required');
}

/** Plain English for describeGrant. */
export function describeWorkspaceRequirement(require) {
  return typeof require?.chatgpt_workspace === 'string' ? [`only from ChatGPT workspace ${require.chatgpt_workspace}`] : [];
}
