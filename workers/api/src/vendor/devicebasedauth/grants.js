/**
 * Grant vocabulary v1: narrowing and plain-English descriptions, and the package's one door to
 * validation (grant-validation.js) and evaluation (grant-evaluation.js).
 * The normative description is spec/evaluation.md; spec/vectors/*.json must pass.
 */
import { describeArea } from './places.js';
import { DAYS } from './windows.js';
import { describeNet } from './net.js';
import { describeOrgRequirements, describeWorkspaceRequirement } from './org-requirements.js';
import { describeSubjectRequirement } from './subjects.js';
import { describeModelLimits } from './model-limits.js';
import { GATE_LIMITS } from './vocabulary.js';
import { actionMatches, grantGates, resourceMatches } from './grant-evaluation.js';
import { isObject } from './shapes.js';

export { VOCABULARY_VERSION, VOCABULARY_VERSIONS, GATE_LIMITS, GATE_KINDS, STEP_UP_GATES, grantsUseNet, grantsWaitLong, grantsUsePolygons, grantsUseNamedLists, grantsNeedVersion2 } from './vocabulary.js';
export { parseIp, parseCidr, ipInCidr, sameIp } from './ip.js';
export { distanceMeters, AREA_LIMITS } from './places.js';
export { DAYS, validTimeZone, localTime, inWindow } from './windows.js';
export { AREA_LIST_ID, HOURS_LIST_ID, AREA_LIST_TYP, HOURS_LIST_TYP, NAMED_LIST_LIMITS, areaListErrors, hoursListErrors, grantNamedLists, createAreaListResolver, createHoursListResolver } from './named-lists.js';
export { validateNet, describeNet, validHostName, NET_LIMITS, ADDRESS_LIST_ID } from './net.js';
export { ORG_REQUIREMENTS, ORG_REQUIRE_KEYS, orgRequirements, membershipSatisfies } from './org-requirements.js';
export { SUBJECT_PROVIDERS, requestedSubjects, subjectClaims } from './subjects.js';
export { BROKER_PAYERS, BROKER_SERVER_TOOLS, MAX_OUTPUT_TOKENS, MAX_GRANT_LINKS, MAX_GRANT_TOOLS, GRANT_LINK_ID, GRANT_TOOL_FUNCTION, CAVEAT_KEYS, grantCaveats, validGrantTool, toolAllowedByGrant } from './model-limits.js';
export { USE_PERIODS, LIMITS, validateGrant, validateGrants } from './grant-validation.js';
export { gateFact, holdToGatePolicy, policyRequirements, POLICY_REQUIREMENTS } from './gate-policy.js';
export { actionMatches, resourceMatches, grantGates, evaluateGrant, evaluateGrants } from './grant-evaluation.js';

const PERIOD_SECONDS = { minute: 60, hour: 3600, day: 86400, month: 2592000 };


/** The namespace of an action ("hashbin" for "hashbin:content:write"). */
export function actionNamespace(action) { return action.split(':')[0]; }

/** Length of a usage period in seconds (total = Infinity). */
export function periodSeconds(per) { return PERIOD_SECONDS[per] ?? Infinity; }

const deepEqual = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const patternCovered = (child, parents, matches) => parents.some(p => {
  if (p === child) return true;
  if (!child.endsWith('*')) return matches(p, child);
  return p.endsWith('*') && child.startsWith(p.slice(0, -1));
});

/** "android:<package>:<sha256>" reads as the Android package and the start of its signer digest. */
function describeAppId(id) {
  const android = /^android:([^:]+):([0-9a-f]{64})$/.exec(String(id));
  return android ? `${android[1]} (Android, signed by ${android[2].slice(0, 16)}…)` : String(id);
}

/**
 * Conservative check that a child grant can never allow more than a parent grant:
 * every action and resource is covered, and every parent constraint appears unchanged.
 */
export function isNarrowing(child, parent) {
  if (!child.actions.every(a => patternCovered(a, parent.actions, actionMatches))) return false;
  const parentResources = parent.resources || ['*'];
  if (!(child.resources || ['*']).every(r => patternCovered(r, parentResources, resourceMatches))) return false;
  for (const key of ['when', 'where', 'net', 'limits', 'require']) if (parent[key] !== undefined && !deepEqual(child[key], parent[key])) return false;
  return true;
}

/** Is every child grant a narrowing of some parent grant? */
export function grantsNarrow(childGrants, parentGrants) {
  return childGrants.every(child => parentGrants.some(parent => isNarrowing(child, parent)));
}

const DAY_NAMES = { sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' };
function list(items, joiner = 'or') {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${joiner} ${items.at(-1)}`;
}
function describeDays(days) {
  if (!days || days.length === 7) return 'every day';
  const key = DAYS.filter(d => days.includes(d)).join(',');
  if (key === 'mon,tue,wed,thu,fri') return 'weekdays';
  if (key === 'sun,sat') return 'weekends';
  return list(DAYS.filter(d => days.includes(d)).map(d => DAY_NAMES[d]));
}
const iso = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');

/** "2 minutes", "1 hour", "90 seconds". */
export function describeSeconds(seconds) {
  const unit = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (seconds % 86400 === 0) return unit(seconds / 86400, 'day');
  if (seconds % 3600 === 0) return unit(seconds / 3600, 'hour');
  if (seconds % 60 === 0) return unit(seconds / 60, 'minute');
  return unit(seconds, 'second');
}

/** One gate entry in plain English; allow-on-timeout says plainly that silence lets it through. */
export function describeGateEntry(entry) {
  const who = list(entry.any.map(g => g === 'owner' ? 'the account owner' : `gate ${g}`));
  const wait = describeSeconds(entry.timeout_s ?? GATE_LIMITS.defaultTimeout);
  const approval = entry.on_timeout === 'allow'
    ? `approved by ${who}, or allowed anyway if nobody answers within ${wait}`
    : `approved by ${who} within ${wait}`;
  return entry.min_wait_s ? `${approval}, and never before ${describeSeconds(entry.min_wait_s)} have passed` : approval;
}

/** One requirement of an audience's gate policy (spec/evaluation.md §3.8) in plain English. */
export function describeGateRequirement({ kinds, approvals, people, min_wait_s: wait, others_only: others }) {
  return [
    kinds ? `a gate of kind ${kinds.join(' or ')}` : 'any gate',
    ...(approvals > 1 ? [`that needs at least ${approvals} approvals`] : []),
    ...(people ? [`${people} or more of them from people`] : []),
    ...(others ? ['not counting the account owner’s own vote'] : []),
    ...(wait ? [`with a wait of at least ${describeSeconds(wait)}`] : [])
  ].join(', ');
}

function describeWhen(when) {
  const times = [...(when.windows ? [`${list(when.windows.map(w => `${describeDays(w.days)} ${w.from}–${w.to}`))} (${when.tz} time)`] : []), ...(when.lists || []).map(l => `the hours in list ${l.id}`)];
  return [
    ...(times.length ? [times.join(' or ')] : []),
    ...(when.not_before !== undefined ? [`from ${iso(when.not_before)}`] : []),
    ...(when.not_after !== undefined ? [`until ${iso(when.not_after)}`] : [])
  ];
}

const SEEN_BY = { network: 'as seen from its network connection', device: 'as reported by the device', both: 'both as seen from its network and as reported by the device' };
function describeWhere(where) {
  const places = [...(where.countries || []), ...(where.regions || []), ...(where.areas || []).map(describeArea), ...(where.lists || []).map(l => `an area in list ${l.id}`)];
  return [
    ...(places.length ? [`only from ${list(places)} (${SEEN_BY[where.source] || ''})`] : []),
    ...(where.networks ? [`only from network ${list(where.networks)}`] : [])
  ];
}

function describeLimits({ uses, spend_usd_per_month: spend }) {
  const parts = [];
  if (uses) parts.push(`at most ${uses.count} time${uses.count === 1 ? '' : 's'} ${uses.per === 'total' ? 'in total' : `per ${uses.per}`}`);
  if (spend !== undefined) parts.push(`spending at most $${spend.toFixed(2)} per month`);
  return parts;
}

const ATTESTED = { strongbox: 'only with a key attested to be in a StrongBox secure element', hardware: 'only with a key attested to be in secure hardware' };
function describeRequire(grant) {
  const { attestation, app_ids: apps, verified_boot: boot, step_up: stepUp, gates, gates_reuse_s: reuse, confirmation } = grant.require;
  return [
    ...(Object.hasOwn(ATTESTED, attestation) ? [ATTESTED[attestation]] : []),
    ...(Array.isArray(apps) ? [`only from the attested app${apps.length > 1 ? 's' : ''} ${apps.map(describeAppId).join(', ')}`] : []),
    ...(boot ? ['only from a device attested to have verified boot and a locked bootloader'] : []),
    ...(stepUp ? ['with the owner approving each use'] : []),
    ...(Array.isArray(gates) ? grantGates(grant).map(describeGateEntry) : []),
    ...(reuse ? [`one approval covering repeated uses for ${describeSeconds(reuse)}`] : []),
    ...(confirmation ? ['only while the device holds a recent confirmation'] : [])
  ];
}

/** Describe a grant in plain English. */
export function describeGrant(grant) {
  if (!isObject(grant) || !Array.isArray(grant.actions)) return 'An invalid grant (it allows nothing).';
  const resources = grant.resources || ['*'];
  const parts = [
    `May ${list(grant.actions.map(a => `"${a}"`))}`,
    resources.length === 1 && resources[0] === '*' ? 'on any resource' : `on ${list(resources.map(r => r.endsWith('*') ? `resources starting with "${r.slice(0, -1)}"` : `"${r}"`))}`,
    ...(grant.when ? describeWhen(grant.when) : []),
    ...(grant.where ? describeWhere(grant.where) : []),
    ...(isObject(grant.net) ? describeNet(grant.net) : []),
    ...(grant.limits ? describeLimits(grant.limits) : []),
    ...describeModelLimits(grant.limits),
    ...(grant.require ? describeRequire(grant) : []),
    ...describeOrgRequirements(grant.require),
    ...describeWorkspaceRequirement(grant.require),
    ...describeSubjectRequirement(grant.require),
    ...(grant.require?.online ? ['checked online with devicebasedauth.org every time'] : [])
  ];
  return `${parts.join(', ')}.`;
}
