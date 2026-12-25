/**
 * Grant validation (spec/evaluation.md §3): the constraints a grant may carry and the shape of each.
 * Split from grants.js, which re-exports what callers use.
 */
import { parseCidr } from './ip.js';
import { validateAreas } from './places.js';
import { validTimeZone, validateWindows } from './windows.js';
import { validateListRefs } from './named-lists.js';
import { validateNet, netUnknownKeys } from './net.js';
import { ORG_REQUIRE_KEYS, validateOrgRequirements, validateWorkspaceRequirement } from './org-requirements.js';
import { validateSubjectRequirement } from './subjects.js';
import { MODEL_LIMIT_KEYS, validateModelLimits } from './model-limits.js';
import { GATE_LIMITS } from './vocabulary.js';
import { checkKeys, isObject } from './shapes.js';

export const USE_PERIODS = ['minute', 'hour', 'day', 'month', 'total'];
const GRANT_KEYS = new Set(['actions', 'resources', 'when', 'where', 'net', 'limits', 'require']);
const WHEN_KEYS = new Set(['tz', 'windows', 'lists', 'not_before', 'not_after']);
const WHERE_KEYS = new Set(['source', 'countries', 'regions', 'areas', 'lists', 'networks']);
const LIMIT_KEYS = new Set(['uses', 'spend_usd_per_month', ...MODEL_LIMIT_KEYS]);
const USES_KEYS = new Set(['count', 'per']);
const REQUIRE_KEYS = new Set(['online', 'step_up', 'attestation', 'verified_boot', 'app_ids', 'gates', 'gates_reuse_s', 'confirmation', 'subject', 'chatgpt_workspace', ...ORG_REQUIRE_KEYS]);
const GATE_ENTRY_KEYS = new Set(['any', 'timeout_s', 'on_timeout', 'min_wait_s']);
const GATE_ID = /^gate_[A-Za-z0-9]{8,64}$/;
export const ATTESTATION_LEVELS = { hardware: ['tee', 'strongbox', 'secure_enclave', 'tpm'], strongbox: ['strongbox'] };
// An Apple app id: the 10-character team id, a dot, the bundle id.
const APP_ID = /^[A-Z0-9]{10}\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;
const ANDROID_APP_ID = /^android:[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+:[0-9a-f]{64}$/;
const MAX_APP_IDS = 16;
const ACTION = /^[a-z0-9-]{1,32}(?::[a-z0-9_.-]{1,64})*:(?:[a-z0-9_.-]{1,64}|\*)$/;
export const LIMITS = Object.freeze({ grants: 32, actions: 64, resources: 64, windows: 16, places: 64, networks: 64, resourceLength: 256 });



function checkStringList(value, path, errors, max, test, message) {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) { errors.push(`${path} must be a list of 1–${max} entries`); return; }
  value.forEach((item, i) => { if (typeof item !== 'string' || !test(item)) errors.push(`${path}[${i}] ${message}`); });
}

function validateWhen(when, path, errors) {
  const { tz, windows, lists, not_before: nb, not_after: na } = when;
  if (windows !== undefined) {
    if (!validTimeZone(tz)) errors.push(`${path}.tz must be an IANA time zone when windows are given`);
    validateWindows(windows, `${path}.windows`, errors, LIMITS.windows);
  } else if (tz !== undefined && !validTimeZone(tz)) errors.push(`${path}.tz must be an IANA time zone`);
  if (lists !== undefined) validateListRefs(lists, 'hours', `${path}.lists`, errors);
  for (const [k, v] of [['not_before', nb], ['not_after', na]]) if (v !== undefined && !Number.isSafeInteger(v)) errors.push(`${path}.${k} must be a NumericDate (seconds)`);
  if (Number.isSafeInteger(nb) && Number.isSafeInteger(na) && nb >= na) errors.push(`${path}.not_before must be earlier than not_after`);
}

function validateWhere(where, path, errors) {
  const { source, countries, regions, areas, lists, networks } = where;
  if (!['network', 'device', 'both'].includes(source)) errors.push(`${path}.source must be "network", "device" or "both"`);
  if (countries !== undefined) checkStringList(countries, `${path}.countries`, errors, LIMITS.places, c => /^[A-Z]{2}$/.test(c), 'must be an ISO 3166-1 alpha-2 code like "US"');
  if (regions !== undefined) checkStringList(regions, `${path}.regions`, errors, LIMITS.places, r => /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(r), 'must be an ISO 3166-2 code like "US-MO"');
  if (areas !== undefined) {
    if (!Array.isArray(areas) || areas.length === 0 || areas.length > LIMITS.places) errors.push(`${path}.areas must be a list of 1–${LIMITS.places} areas`);
    else validateAreas(areas, `${path}.areas`, errors);
  }
  if (lists !== undefined) validateListRefs(lists, 'area', `${path}.lists`, errors);
  if (networks !== undefined) checkStringList(networks, `${path}.networks`, errors, LIMITS.networks, n => !!parseCidr(n), 'must be a CIDR range like "203.0.113.0/24"');
  if ([countries, regions, areas, lists, networks].every(value => value === undefined)) errors.push(`${path} needs at least one of countries, regions, areas, lists or networks`);
  if (source === 'device' && (countries || regions || networks)) errors.push(`${path} with source "device" can only use areas and area lists (a device reports coordinates, not countries or networks)`);
}

function validateLimits(limits, path, errors) {
  const { uses, spend_usd_per_month: spend } = limits;
  if (uses !== undefined && checkKeys(uses, USES_KEYS, `${path}.uses`, errors)) {
    if (!Number.isSafeInteger(uses.count) || uses.count < 1 || uses.count > 1e9) errors.push(`${path}.uses.count must be an integer from 1 to 1,000,000,000`);
    if (!USE_PERIODS.includes(uses.per)) errors.push(`${path}.uses.per must be one of ${USE_PERIODS.join(', ')}`);
  }
  if (spend !== undefined && !(Number.isFinite(spend) && spend >= 0 && spend <= 1e6)) errors.push(`${path}.spend_usd_per_month must be a number from 0 to 1,000,000`);
  validateModelLimits(limits, path, errors);
}

function validateGateEntry(entry, path, errors) {
  if (!checkKeys(entry, GATE_ENTRY_KEYS, path, errors)) return;
  const { any, timeout_s: timeout, min_wait_s: wait, on_timeout: onTimeout } = entry;
  const whole = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!(Array.isArray(any) && any.length >= 1 && any.length <= GATE_LIMITS.gates && any.every(g => typeof g === 'string' && (g === 'owner' || GATE_ID.test(g))) && new Set(any).size === any.length)) errors.push(`${path}.any must list 1–${GATE_LIMITS.gates} different gates ("owner" or gate ids like "gate_01JE…")`);
  if (timeout !== undefined && !whole(timeout, GATE_LIMITS.minTimeout, GATE_LIMITS.maxWebhookTimeout)) errors.push(`${path}.timeout_s must be an integer from ${GATE_LIMITS.minTimeout} to ${GATE_LIMITS.maxWebhookTimeout} (over ${GATE_LIMITS.maxTimeout} only for webhook gates)`);
  if (wait !== undefined && !whole(wait, 0, Number.isSafeInteger(timeout) ? timeout : GATE_LIMITS.defaultTimeout)) errors.push(`${path}.min_wait_s must be an integer from 0 to timeout_s`);
  if (onTimeout !== undefined && onTimeout !== 'deny' && onTimeout !== 'allow') errors.push(`${path}.on_timeout must be "deny" or "allow"`);
}

function validateGates(require, path, errors) {
  const { gates, gates_reuse_s: reuse } = require;
  if (gates !== undefined) {
    if (!Array.isArray(gates) || gates.length === 0 || gates.length > GATE_LIMITS.entries) errors.push(`${path}.gates must be a list of 1–${GATE_LIMITS.entries} gate entries`);
    else gates.forEach((entry, i) => validateGateEntry(entry, `${path}.gates[${i}]`, errors));
    if (require.step_up === true) errors.push(`${path} has both step_up and gates; step_up means gates [{ "any": ["owner"] }], so list "owner" in gates instead`);
  }
  if (reuse !== undefined) {
    if (!(Number.isSafeInteger(reuse) && reuse >= 0 && reuse <= GATE_LIMITS.maxReuse)) errors.push(`${path}.gates_reuse_s must be an integer from 0 to ${GATE_LIMITS.maxReuse}`);
    if (gates === undefined && require.step_up !== true) errors.push(`${path}.gates_reuse_s needs gates or step_up`);
  }
}

const validAppId = id => typeof id === 'string' && id.length <= 200 && (APP_ID.test(id) || ANDROID_APP_ID.test(id));

function validateRequire(require, path, errors) {
  const boolean = key => { if (require[key] !== undefined && typeof require[key] !== 'boolean') errors.push(`${path}.${key} must be true or false`); };
  const { attestation, app_ids: apps } = require;
  ['online', 'step_up', 'verified_boot'].forEach(boolean);
  if (attestation !== undefined && (typeof attestation !== 'string' || !Object.hasOwn(ATTESTATION_LEVELS, attestation))) errors.push(`${path}.attestation must be "hardware" or "strongbox"`);
  validateGates(require, path, errors);
  validateOrgRequirements(require, path, errors);
  validateWorkspaceRequirement(require, path, errors);
  validateSubjectRequirement(require, path, errors);
  boolean('confirmation');
  if (apps !== undefined && !(Array.isArray(apps) && apps.length >= 1 && apps.length <= MAX_APP_IDS && apps.every(validAppId))) errors.push(`${path}.app_ids must list 1–${MAX_APP_IDS} app ids (Apple TEAMID.bundle.id, or android:<package>:<signing certificate SHA-256, lowercase hex>)`);
}

/**
 * Validate one grant. Returns a list of human-readable problems (empty when valid).
 * Issuers reject anything invalid; verifiers deny grants with unknown constraints.
 */
export function validateGrant(grant, path = 'grant') {
  const errors = [];
  if (!checkKeys(grant, GRANT_KEYS, path, errors)) return errors;
  const section = (key, keys, validate) => {
    if (grant[key] !== undefined && checkKeys(grant[key], keys, `${path}.${key}`, errors)) validate(grant[key], `${path}.${key}`, errors);
  };
  checkStringList(grant.actions, `${path}.actions`, errors, LIMITS.actions, a => ACTION.test(a), 'must look like "namespace:verb" or "namespace:*"');
  if (grant.resources !== undefined) checkStringList(grant.resources, `${path}.resources`, errors, LIMITS.resources, r => r.length > 0 && r.length <= LIMITS.resourceLength, `must be 1–${LIMITS.resourceLength} characters`);
  section('when', WHEN_KEYS, validateWhen);
  section('where', WHERE_KEYS, validateWhere);
  if (grant.net !== undefined) errors.push(...netUnknownKeys(grant.net).map(k => `${path}.${k} is not allowed`), ...validateNet(grant.net, `${path}.net`));
  section('limits', LIMIT_KEYS, validateLimits);
  section('require', REQUIRE_KEYS, validateRequire);
  return errors;
}

/** Validate a grant list. */
export function validateGrants(grants) {
  if (!Array.isArray(grants) || grants.length === 0 || grants.length > LIMITS.grants) return [`grants must be a list of 1–${LIMITS.grants} grants`];
  return grants.flatMap((grant, i) => validateGrant(grant, `grants[${i}]`));
}

/** The constraints of a grant this vocabulary does not know, as paths ("when.moon"). */
export function unknownConstraints(grant) {
  if (!isObject(grant)) return ['grant'];
  const inside = (key, known) => isObject(grant[key]) ? Object.keys(grant[key]).filter(k => !known.has(k)).map(k => `${key}.${k}`) : [];
  return [
    ...Object.keys(grant).filter(k => !GRANT_KEYS.has(k)),
    ...inside('when', WHEN_KEYS),
    ...inside('where', WHERE_KEYS),
    ...netUnknownKeys(grant.net),
    ...inside('limits', LIMIT_KEYS),
    ...inside('require', REQUIRE_KEYS)
  ];
}
