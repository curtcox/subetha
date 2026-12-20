/**
 * The grant vocabulary's versions and gate bounds (spec/credential.md `ver`, spec/evaluation.md
 * §3.6). Split from grants.js, which re-exports all of it.
 */
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Vocabulary 1, or 2 when a grant uses `net`, a polygon area, a named area or hours list, or waits more than a day for a gate (spec/credential.md). */
export const VOCABULARY_VERSION = 1;
export const VOCABULARY_VERSIONS = Object.freeze([1, 2]);
/** True when a grant uses `net`. */
export const grantsUseNet = grants => Array.isArray(grants) && grants.some(g => isObject(g) && g.net !== undefined);
/** True when a gate entry waits longer than a day (only webhook gates may: GATE_LIMITS.maxWebhookTimeout). */
export const grantsWaitLong = grants => Array.isArray(grants) && grants.some(g => isObject(g) && isObject(g.require) && Array.isArray(g.require.gates) &&
  g.require.gates.some(e => isObject(e) && Number.isSafeInteger(e.timeout_s) && e.timeout_s > GATE_LIMITS.maxTimeout));
/** True when a grant's `where.areas` holds a polygon. */
export const grantsUsePolygons = grants => Array.isArray(grants) && grants.some(g => isObject(g) && isObject(g.where) && Array.isArray(g.where.areas) &&
  g.where.areas.some(a => isObject(a) && a.polygon !== undefined));
/** True when a grant names an area list (`where.lists`) or an hours list (`when.lists`). */
export const grantsUseNamedLists = grants => Array.isArray(grants) && grants.some(g => isObject(g) && ((isObject(g.where) && g.where.lists !== undefined) || (isObject(g.when) && g.when.lists !== undefined)));
/** True when any grant needs vocabulary 2. */
export const grantsNeedVersion2 = grants => grantsUseNet(grants) || grantsWaitLong(grants) || grantsUsePolygons(grants) || grantsUseNamedLists(grants);
/**
 * Bounds on gate entries (spec/evaluation.md §3.6). An entry waits at most a day, or a week when
 * every gate in it is a webhook gate (the issuer checks kinds; the vocabulary allows a week).
 */
export const GATE_LIMITS = Object.freeze({ entries: 3, gates: 5, minTimeout: 10, maxTimeout: 86400, maxWebhookTimeout: 604800, defaultTimeout: 300, maxReuse: 3600 });
/** The gate kinds an audience policy can name. `owner` is the built-in step-up approver. */
export const GATE_KINDS = Object.freeze(['owner', 'dba-device', 'totp', 'webauthn', 'webhook', 'duo', 'okta-verify', 'group', 'digital_credential', 'circle']);
/** `require.step_up: true` is exactly this gate list. */
export const STEP_UP_GATES = Object.freeze([Object.freeze({ any: Object.freeze(['owner']), timeout_s: 600, on_timeout: 'deny' })]);
