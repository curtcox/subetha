/**
 * Named area and hours lists (done/named_area_lists.md): grants name them in `where.lists` and
 * `when.lists`, the issuer publishes them signed (spec/credential.md §7b), and the verifier
 * resolves them into `context.area_lists` and `context.hours_lists` before evaluating
 * (spec/evaluation.md §3.3, §3.4).
 */
import { validateAreas, areaMatches } from './places.js';
import { validTimeZone, validateWindows, localTime, inWindow } from './windows.js';
import { createPublishedListResolver } from './address-lists.js';

export const AREA_LIST_ID = /^arl_[A-Za-z0-9]{8,64}$/;
export const HOURS_LIST_ID = /^hrl_[A-Za-z0-9]{8,64}$/;
export const AREA_LIST_TYP = 'dba-areas+jwt';
export const HOURS_LIST_TYP = 'dba-hours+jwt';
/** A grant names 1–8 lists of each kind; an area list holds 1–256 areas with at most 2,048 polygon corners; an hours list 1–64 windows. */
export const NAMED_LIST_LIMITS = Object.freeze({ refs: 8, areas: 256, listCorners: 2048, windows: 64, uriLength: 512 });
const LIST_URI = /^(?:https:\/\/[^\s/]+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?)\/\S*$/;
const REF_KEYS = new Set(['id', 'uri']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Validate `where.lists` (kind "area") or `when.lists` (kind "hours") at `path`. */
export function validateListRefs(value, kind, path, errors) {
  const pattern = kind === 'area' ? AREA_LIST_ID : HOURS_LIST_ID;
  const prefix = kind === 'area' ? 'arl_' : 'hrl_';
  if (!Array.isArray(value) || value.length === 0 || value.length > NAMED_LIST_LIMITS.refs) { errors.push(`${path} must be a list of 1–${NAMED_LIST_LIMITS.refs} lists`); return; }
  const ids = new Set();
  value.forEach((l, i) => {
    const ok = isObject(l) && Object.keys(l).every(k => REF_KEYS.has(k)) && typeof l.id === 'string' && pattern.test(l.id)
      && typeof l.uri === 'string' && l.uri.length <= NAMED_LIST_LIMITS.uriLength && LIST_URI.test(l.uri);
    if (!ok) { errors.push(`${path}[${i}] must be { id: "${prefix}…", uri: "https://…" }`); return; }
    if (ids.has(l.id)) errors.push(`${path} names ${l.id} twice`);
    ids.add(l.id);
  });
}

/** Errors in an area list's body (`areas`); none for a valid one. */
export function areaListErrors(body) {
  const errors = [];
  const areas = body?.areas;
  if (!Array.isArray(areas) || areas.length === 0 || areas.length > NAMED_LIST_LIMITS.areas) errors.push(`areas must be a list of 1–${NAMED_LIST_LIMITS.areas} areas`);
  else validateAreas(areas, 'areas', errors, NAMED_LIST_LIMITS.listCorners);
  return errors;
}

/** Errors in an hours list's body (`tz`, `windows`); none for a valid one. */
export function hoursListErrors(body) {
  const errors = [];
  if (!validTimeZone(body?.tz)) errors.push('tz must be an IANA time zone');
  validateWindows(body?.windows, 'windows', errors, NAMED_LIST_LIMITS.windows);
  return errors;
}

// The verifier's copy of a list, when it holds a valid one (anything else is unavailable).
const held = (lists, id, valid) => isObject(lists) && Object.hasOwn(lists, id) && isObject(lists[id]) && valid(lists[id]) ? lists[id] : null;
export const heldAreaList = (context, id) => held(context.area_lists, id, l => areaListErrors(l).length === 0);
export const heldHoursList = (context, id) => held(context.hours_lists, id, l => hoursListErrors(l).length === 0);

/** Does the location match an area of an available listed area list? */
export function areaListsMatch(refs, context, loc, slack) {
  return (refs || []).some(r => heldAreaList(context, r.id)?.areas.some(a => areaMatches(a, loc, slack)));
}

/** Is `now` inside a window of an available listed hours list (each in its own zone)? */
export function hoursListsMatch(refs, context, now) {
  return (refs || []).some(r => {
    const list = heldHoursList(context, r.id);
    if (!list) return false;
    const local = localTime(now, list.tz);
    return list.windows.some(w => inWindow(w, local));
  });
}

/** The reasons for the lists that could not be consulted, in grant order. */
export function unavailableAreaLists(refs, context) {
  return (refs || []).filter(r => !heldAreaList(context, r.id)).map(r => `area_list_unavailable:${r.id}`);
}
export function unavailableHoursLists(refs, context) {
  return (refs || []).filter(r => !heldHoursList(context, r.id)).map(r => `hours_list_unavailable:${r.id}`);
}

/** Every list of a kind the grants name, once each: [{ id, uri }]. */
export function grantNamedLists(grants, kind) {
  const seen = new Map();
  for (const grant of Array.isArray(grants) ? grants : []) {
    const lists = kind === 'area' ? grant?.where?.lists : grant?.when?.lists;
    if (Array.isArray(lists)) for (const l of lists) if (l && typeof l.id === 'string' && typeof l.uri === 'string' && !seen.has(l.id)) seen.set(l.id, { id: l.id, uri: l.uri });
  }
  return [...seen.values()];
}

/** What a verifier keeps of a live area list, or null when its body is not valid. */
const areaBody = p => areaListErrors(p).length ? null : { areas: p.areas, ver: p.ver };
/** What a verifier keeps of a live hours list, or null when its body is not valid. */
const hoursBody = p => hoursListErrors(p).length ? null : { tz: p.tz, windows: p.windows, ver: p.ver };

/** createAreaListResolver({ issuer, fetch, now, jwks, maxAge, staleFor }): area lists (spec/lists.md §2). */
export function createAreaListResolver(options) {
  return createPublishedListResolver({ ...options, typ: AREA_LIST_TYP, body: areaBody, tombstone: p => Array.isArray(p.areas) });
}

/** createHoursListResolver({ issuer, fetch, now, jwks, maxAge, staleFor }): hours lists (spec/lists.md §2). */
export function createHoursListResolver(options) {
  return createPublishedListResolver({ ...options, typ: HOURS_LIST_TYP, body: hoursBody, tombstone: p => Array.isArray(p.windows) });
}
