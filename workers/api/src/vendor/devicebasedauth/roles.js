/**
 * Roles (spec/roles.md): a named set of devices, by device key id, that an account defines and the
 * issuer publishes signed beside the status lists. `role:<id>` may stand for its members in a
 * message's `to`, in a grant's `resources` and in a peer's name.
 */
import { createPublishedListResolver } from './address-lists.js';
import { DEVICE_KEY_ID } from './device-key.js';

export const ROLE_ID = /^role_[A-Za-z0-9]{8,64}$/;
export const ROLE_TYP = 'dba-role+jwt';
/** The most devices a role may hold. */
export const ROLE_MAX_MEMBERS = 1000;

/** Errors in a role's body ({ max_members, members }); none for a valid one. A role may be empty. */
export function roleErrors(body) {
  const { max_members: max, members } = body ?? {};
  if (!Number.isSafeInteger(max) || max < 1 || max > ROLE_MAX_MEMBERS) return [`max_members must be 1 to ${ROLE_MAX_MEMBERS}`];
  if (!Array.isArray(members) || !members.every(m => typeof m === 'string' && DEVICE_KEY_ID.test(m))) return ['members must list device key ids (dk_…)'];
  if (new Set(members).size !== members.length) return ['members names a device twice'];
  return members.length > max ? [`members lists ${members.length} devices; max_members is ${max}`] : [];
}

/** The role id in `role:<id>`, or null. */
export const roleIdOf = name => typeof name === 'string' && name.startsWith('role:') && ROLE_ID.test(name.slice(5)) ? name.slice(5) : null;

/** Where the issuer of this verified credential publishes a role: beside the credential's status list. */
export function roleUri(payload, id) {
  const uri = payload?.status?.status_list?.uri;
  return typeof uri === 'string' && /\/lists\/[^/]+$/.test(uri) ? uri.replace(/\/lists\/[^/]+$/, `/roles/${id}`) : null;
}

/** The roles a credential's grants name in `resources`, at most 8: [{ id, uri }]. */
export function grantRoles(payload) {
  const ids = new Set();
  for (const grant of Array.isArray(payload?.grants) ? payload.grants : []) for (const r of Array.isArray(grant?.resources) ? grant.resources : []) { const id = roleIdOf(r); if (id) ids.add(id); }
  return [...ids].slice(0, 8).map(id => ({ id, uri: roleUri(payload, id) })).filter(r => r.uri);
}

const held = (roles, id) => roles && typeof roles === 'object' && Object.hasOwn(roles, id) && roleErrors(roles[id]).length === 0 ? roles[id] : null;

/** Does the resource pattern `role:<id>` cover this resource, a device (`device:dk_…`) holding the role? */
export function roleCovers(pattern, resource, roles) {
  const id = roleIdOf(pattern);
  return Boolean(id && typeof resource === 'string' && resource.startsWith('device:') && held(roles, id)?.members.includes(resource.slice(7)));
}

/** The reasons for roles a device resource was checked against that could not be consulted. */
export function unavailableRoles(patterns, resource, roles) {
  if (typeof resource !== 'string' || !resource.startsWith('device:')) return [];
  return [...new Set((patterns || []).map(roleIdOf).filter(id => id && !held(roles, id)))].map(id => `role_unavailable:${id}`);
}

const body = p => roleErrors(p).length ? null : { max_members: p.max_members, members: p.members, ver: p.ver };

/** createRoleResolver({ issuer, fetch, now, jwks, maxAge, staleFor }): roles (spec/roles.md). */
export function createRoleResolver(options) {
  return createPublishedListResolver({ ...options, typ: ROLE_TYP, body, tombstone: p => Array.isArray(p.members) });
}
