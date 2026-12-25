/**
 * Grant evaluation (spec/evaluation.md §3): does a grant allow a request, and what is left for
 * devicebasedauth.org to check online. Split from grants.js, which re-exports what callers use.
 */
import { ipInCidr } from './ip.js';
import { areaMatches } from './places.js';
import { localTime, inWindow } from './windows.js';
import { roleCovers, unavailableRoles } from './roles.js';
import { areaListsMatch, hoursListsMatch, unavailableAreaLists, unavailableHoursLists } from './named-lists.js';
import { checkNetClient } from './net.js';
import { checkOrgRequirements, checkWorkspaceRequirement } from './org-requirements.js';
import { grantCaveats } from './model-limits.js';
import { GATE_LIMITS, STEP_UP_GATES } from './vocabulary.js';
import { ATTESTATION_LEVELS, unknownConstraints, validateGrant } from './grant-validation.js';
import { isObject } from './shapes.js';

// Confirmations (spec/credential.md §9) get the same clock skew as credentials.
const CONFIRMATION_SKEW = 60;
const DEVICE_LOCATION_MAX_AGE = 300;


/** Does an action pattern (exact, or ending in ":*") match an action? */
export function actionMatches(pattern, action) {
  if (pattern === action) return true;
  return pattern.endsWith(':*') && action.startsWith(pattern.slice(0, -1));
}

/** Does a resource pattern ("*", "prefix*" or exact) match a resource? */
export function resourceMatches(pattern, resource) {
  if (pattern === '*') return true;
  if (typeof resource !== 'string') return false;
  if (pattern.endsWith('*')) return resource.startsWith(pattern.slice(0, -1));
  return pattern === resource;
}

/**
 * The gate entries a valid grant requires, with defaults filled in, or null when it requires none.
 * `require.step_up: true` yields STEP_UP_GATES.
 */
export function grantGates(grant) {
  const require = isObject(grant) ? grant.require : undefined;
  if (Array.isArray(require?.gates)) return require.gates.map(e => ({ any: [...e.any], timeout_s: e.timeout_s ?? GATE_LIMITS.defaultTimeout, on_timeout: e.on_timeout ?? 'deny', ...(e.min_wait_s ? { min_wait_s: e.min_wait_s } : {}) }));
  if (require?.step_up === true) return STEP_UP_GATES.map(e => ({ ...e, any: [...e.any] }));
  return null;
}

/** The gates part of an audience's catalog entry (spec/evaluation.md §3.8), or null. */
function gatePolicy(policy) {
  return isObject(policy) && isObject(policy.gates) ? policy.gates : null;
}

function placeMatches(where, loc, kind, context) {
  if (kind === 'network') {
    if (where.countries?.includes(loc.country)) return true;
    if (where.regions?.includes(loc.region)) return true;
  }
  if ((where.areas || where.lists) && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
    // Accuracy is held against the device: unknown or negative accuracy (which would shrink the
    // distance and match anywhere) never matches.
    const slack = kind === 'device' ? (Number.isFinite(loc.acc_m) && loc.acc_m >= 0 ? loc.acc_m : Infinity) : 0;
    const at = { lat: loc.lat, lon: loc.lon };
    return (where.areas || []).some(area => areaMatches(area, at, slack)) || areaListsMatch(where.lists, context, at, slack);
  }
  return false;
}

function checkSource(where, loc, kind, context, reasons) {
  if (!loc) { reasons.push(`location_unavailable:${kind}`); return; }
  if (kind === 'device' && !(Number.isFinite(loc.t) && Math.abs(context.now - loc.t) <= DEVICE_LOCATION_MAX_AGE)) { reasons.push('location_stale:device'); return; }
  const places = where.countries || where.regions || where.areas || where.lists;
  if (places && !placeMatches(where, loc, kind, context)) reasons.push(`outside_location:${kind}`, ...unavailableAreaLists(where.lists, context));
  if (kind === 'network' && where.networks && !where.networks.some(n => ipInCidr(loc.ip, n))) reasons.push('network_not_allowed');
}

function checkWhen(when, context, reasons) {
  const { now } = context;
  if (when.not_before !== undefined && now < when.not_before) reasons.push('before_not_before');
  if (when.not_after !== undefined && now >= when.not_after) reasons.push('after_not_after');
  if (!when.windows && !when.lists) return;
  const inside = when.windows?.some(w => inWindow(w, localTime(now, when.tz))) || hoursListsMatch(when.lists, context, now);
  if (!inside) reasons.push('outside_time_window', ...unavailableHoursLists(when.lists, context));
}

function checkWhere(where, context, reasons) {
  const location = context.location || {};
  for (const kind of ['network', 'device']) if (where.source === kind || where.source === 'both') checkSource(where, location[kind], kind, context, reasons);
}

const bootVerified = attestation => attestation.verified_boot === 'verified' && attestation.device_locked === true;

/**
 * Is the attested app one the grant names? Android's app identity comes from the OS, not the
 * secure hardware, so it counts only when the same attestation shows verified boot and a locked
 * bootloader (spec/evaluation.md §3.6). Each kind of app id matches only its own attestation format.
 */
function appListed(attestation, apps) {
  if (!attestation || !Array.isArray(apps) || typeof attestation.app_id !== 'string' || !apps.includes(attestation.app_id)) return false;
  const android = attestation.format === 'android-key';
  return attestation.app_id.startsWith('android:') === android && (!android || bootVerified(attestation));
}

/**
 * Key attestation is a fact about the credential (device.attestation, signed by the issuer), so it
 * is checked offline like time and place.
 */
function checkAttestation(require, context, reasons) {
  const attestation = isObject(context.attestation) ? context.attestation : null;
  const listed = appListed(attestation, require.app_ids);
  if (require.attestation !== undefined) {
    // Apple App Attest vouches for the app that reported the key, not for the key itself, so it
    // counts only for production builds of apps the grant names (spec/evaluation.md §3.6).
    const vouched = attestation?.format !== 'apple-appattest' || (listed && attestation.environment === 'production');
    if (!attestation || !ATTESTATION_LEVELS[require.attestation].includes(attestation.security_level) || !vouched) reasons.push('attestation_required');
  }
  if (require.app_ids !== undefined && !listed) reasons.push('attested_app_required');
  if (require.verified_boot && !(attestation && bootVerified(attestation))) reasons.push('verified_boot_required');
}

/**
 * A confirmation is checked offline too: verifiers verify the DBA-Confirmation header and pass its
 * claims in, DBA's own /authorize passes its record (spec/evaluation.md §3.6).
 */
function checkConfirmation({ confirmation: c, now }, policy, reasons) {
  if (!isObject(c) || !Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp) || now + CONFIRMATION_SKEW < c.iat) reasons.push('confirmation_required');
  else if (now - CONFIRMATION_SKEW >= c.exp) reasons.push('confirmation_expired');
  else if (c.by_timeout !== false && policy?.fail_open === false) reasons.push('confirmation_by_timeout_refused');
}

/**
 * Do the grant's gates meet an audience policy that requires them? Only DBA knows each gate's kind,
 * so this is checked online; offline the policy makes the grant online-only (spec/evaluation.md §3.8).
 */
function meetsGatePolicy(gates, policy, gateKinds) {
  const kinds = isObject(gateKinds) ? gateKinds : {};
  const kindOf = id => id === 'owner' ? 'owner' : Object.hasOwn(kinds, id) ? kinds[id] : undefined;
  const accepted = kind => typeof kind === 'string' && (!Array.isArray(policy.kinds) || policy.kinds.includes(kind));
  return Boolean(gates?.some(entry => entry.any.every(id => accepted(kindOf(id)))));
}

/** Note in `online` what only devicebasedauth.org can check for this grant. */
function noteOnlineNeeds(grant, gates, policy, online) {
  if (grant.limits?.uses) online.uses = grant.limits.uses;
  if (grant.require?.step_up) online.step_up = true;
  if (gates) {
    online.gates = gates;
    online.gates_reuse_s = grant.require.gates_reuse_s ?? 0;
    if (policy?.fail_open === false) online.fail_open = false;
  }
  if (grant.require?.online) online.required = true;
}

/**
 * Evaluate one grant against a request context. Returns { ok, reasons, online }.
 * `online` lists the checks only devicebasedauth.org can make (usage counters, step-up).
 */
export function evaluateGrant(grant, context) {
  const reasons = []; const online = {};
  const unknown = unknownConstraints(grant);
  if (unknown.length) return { ok: false, reasons: unknown.map(k => `unknown_constraint:${k}`), online };
  if (validateGrant(grant).length) return { ok: false, reasons: ['invalid_grant'], online };
  const { action, resource, roles } = context;
  const require = grant.require ?? {};
  if (!grant.actions.some(p => actionMatches(p, action))) reasons.push('action_not_granted');
  if (!(grant.resources || ['*']).some(p => resourceMatches(p, resource) || roleCovers(p, resource, roles))) reasons.push('resource_not_granted', ...unavailableRoles(grant.resources, resource, roles));
  if (grant.when) checkWhen(grant.when, context, reasons);
  if (grant.where) checkWhere(grant.where, context, reasons);
  checkNetClient(grant.net?.client, context, reasons, online);
  checkAttestation(require, context, reasons);
  const policy = gatePolicy(context.policy);
  if (require.confirmation) checkConfirmation(context, policy, reasons);
  checkOrgRequirements(grant.require, context, reasons, online);
  checkWorkspaceRequirement(grant.require, context, reasons);
  const gates = grantGates(grant);
  if (policy?.require === true) {
    online.gate_policy = true;
    if (context.online && !meetsGatePolicy(gates, policy, context.gate_kinds)) reasons.push('gate_required');
  }
  noteOnlineNeeds(grant, gates, policy, online);
  if (!reasons.length && Object.keys(online).length && !context.online) reasons.push('online_required');
  return { ok: reasons.length === 0, reasons, online };
}

/**
 * Evaluate every grant. Allow when any grant passes (deny by default).
 * context: { now (seconds), action, resource, location: { network, device }, online,
 *   attestation: the credential's device.attestation, if any,
 *   confirmation: { iat, exp, by_timeout } of a verified confirmation, if any,
 *   policy: the audience's catalog entry for the action ({ gates: { require, kinds, fail_open } }),
 *   gate_kinds: { gate id: kind } (online only),
 *   memberships: [{ provider, org, group?, role?, member }] for the account's linked identities (online only) }
 */
export function evaluateGrants(grants, context) {
  if (!Array.isArray(grants)) return { allow: false, grant_index: null, reasons: [['invalid_grants']], online_required: false };
  const results = grants.map(g => evaluateGrant(g, context));
  const index = results.findIndex(r => r.ok);
  const onlineRequired = index < 0 && results.some(r => r.reasons.length === 1 && r.reasons[0] === 'online_required');
  return {
    allow: index >= 0, grant_index: index >= 0 ? index : null,
    grant: index >= 0 ? grants[index] : null,
    online: index >= 0 ? results[index].online : {},
    caveats: index >= 0 ? grantCaveats(grants[index]) : {},
    reasons: results.map(r => r.reasons), online_required: onlineRequired, results
  };
}
