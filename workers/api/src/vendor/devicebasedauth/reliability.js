/**
 * Location reliability (^location-reliability): how often a place, network or timing check passes
 * when it should and when it should not, measured from labelled samples instead of assumed.
 *
 * A sample is what a verifier would have seen at one moment, plus the truth the owner recorded:
 *   { at: seconds, device?: id, inside: ['office', …] (the areas it really was in),
 *     tags?: ['vpn', 'relay', …] (deliberate tests), location: { network?: { ip, country, region,
 *     lat, lon, rtt_ms }, device?: { lat, lon, acc_m, t? } } }
 * A check is a grant's evidence rules for one named area:
 *   { name, area, grant: { where?, net?, when? } }
 * It should pass on samples whose `inside` lists its area, and fail on the others. Named lists and
 * DNS names the checks use come in `resolved` ({ address_lists, area_lists, hours_lists, dns },
 * as the verifier's resolvers return them); without them they count as unavailable.
 */
import { evaluateGrants, validateGrants } from './grants.js';
import { distanceMeters } from './places.js';
import { NET_LIMITS } from './net.js';

const ACTION = 'dba-check:run';
const CHECK_KEYS = new Set(['where', 'net', 'when']);
const rate = (k, n) => n ? Math.round((k / n) * 1000) / 1000 : null;

/** Problems with a check list (empty when it can be used). */
export function reliabilityCheckErrors(checks) {
  if (!Array.isArray(checks) || checks.length === 0 || checks.length > 64) return ['checks must be a list of 1–64 checks'];
  const errors = [];
  const names = new Set();
  checks.forEach((c, i) => {
    if (!c || typeof c !== 'object' || typeof c.name !== 'string' || !c.name || typeof c.area !== 'string' || !c.area) { errors.push(`checks[${i}] needs a name and an area`); return; }
    if (names.has(c.name)) errors.push(`checks[${i}].name ${c.name} is used twice`);
    names.add(c.name);
    const keys = Object.keys(c.grant || {});
    if (!keys.length || keys.some(k => !CHECK_KEYS.has(k))) { errors.push(`checks[${i}].grant must hold where, net or when only`); return; }
    for (const e of validateGrants([{ actions: [ACTION], ...c.grant }])) errors.push(`checks[${i}]: ${e.replace(/^grants\[0\]\.?/, '')}`);
  });
  return errors;
}

/** Does one check pass on one sample? { pass, reasons } */
export function runCheck(check, sample, resolved = {}) {
  // A recorded device reading is from the sample's moment unless it says otherwise (its `t`).
  const location = { ...sample.location };
  if (location.device && !Number.isFinite(location.device.t)) location.device = { ...location.device, t: sample.at };
  const context = { action: ACTION, now: sample.at, location, online: true, ...resolved };
  const result = evaluateGrants([{ actions: [ACTION], ...check.grant }], context);
  return { pass: result.allow, reasons: result.allow ? [] : result.reasons[0] };
}

/** Area and tag names in samples: letters, digits, ".", "_" or "-", 1–64 characters. */
export const SAMPLE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * One labelled sample, as `dba location sample` and the browser page (/tools/location.html) record
 * it. `net` is what GET /api/v1/net-test answered (null when it was not asked), `reading` the
 * device's own location { lat, lon, acc_m, t? } (null when there was none); `inside` lists the
 * areas the owner says it really was in ([] when away). Names are checked: a TypeError says which.
 */
export function locationSample({ at, device, inside = [], tags, net = null, reading = null }) {
  const names = (list, what) => {
    if (!Array.isArray(list) || list.some(n => typeof n !== 'string' || !SAMPLE_NAME.test(n))) throw new TypeError(`${what} must be names of letters, digits, ".", "_" or "-"`);
    return [...new Set(list)];
  };
  const location = {};
  if (net) location.network = { ...(net.network || {}), ...(net.address ? { ip: net.address } : {}), rtt_ms: net.rtt_ms };
  if (reading) location.device = reading;
  return {
    at, ...(device !== undefined ? { device } : {}), inside: names(inside, 'inside'),
    ...(tags !== undefined ? { tags: names(tags, 'tags') } : {}), location
  };
}

/** Samples from JSON lines (a `location-samples.jsonl` file); blank and unreadable lines are skipped. */
export function parseSamples(text) {
  return String(text || '').split('\n').map(line => line.trim()).filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

/** Samples as JSON lines, one per line, as `dba location report --file` reads them. */
export const samplesText = samples => samples.map(s => `${JSON.stringify(s)}\n`).join('');

/** The network an address is in, as a rule would name it: /24 for IPv4, /64 for IPv6 (null when unreadable). */
export function networkOf(address) {
  if (typeof address !== 'string' || !address) return null;
  if (!address.includes(':')) { const p = address.split('.'); return p.length === 4 ? `${p.slice(0, 3).join('.')}.0/24` : null; }
  const [head, tail = ''] = address.split('::');
  const a = head ? head.split(':') : []; const b = tail ? tail.split(':') : [];
  const groups = [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return groups.length === 8 ? `${groups.slice(0, 4).map(g => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64` : null;
}

/** The smallest circle (rounded up, at least `min` metres) around a centroid holding every point, each widened by its accuracy. */
function circleAround(points, min) {
  const lat = points.reduce((t, p) => t + p.lat, 0) / points.length;
  const lon = points.reduce((t, p) => t + p.lon, 0) / points.length;
  const centre = { lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 };
  const reach = Math.max(...points.map(p => distanceMeters(centre, p) + (p.acc_m || 0)));
  return { ...centre, radius_m: Math.max(min, Math.ceil((reach * 1.25) / 10) * 10) };
}

/**
 * Starting checks fitted to the samples taken inside each area: a device place (a circle around the
 * device's readings), a network place (around where the network placed it), its address ranges
 * (/24 or /64 of each address seen) and a round trip half again the slowest seen. They pass on the
 * samples they were fitted to by construction; their false-pass rates, and their pass rates on
 * later samples, are what to look at.
 */
export function suggestChecks(samples) {
  const usable = (Array.isArray(samples) ? samples : []).filter(s => s && Number.isFinite(s.at) && Array.isArray(s.inside));
  const areas = [...new Set(usable.flatMap(s => s.inside))].filter(a => typeof a === 'string' && SAMPLE_NAME.test(a)).sort();
  const coords = p => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180;
  const checks = [];
  for (const area of areas) {
    const inside = usable.filter(s => s.inside.includes(area));
    const readings = inside.map(s => s.location?.device).filter(d => coords(d) && Number.isFinite(d.acc_m) && d.acc_m >= 0);
    const places = inside.map(s => s.location?.network).filter(coords);
    const nets = [...new Set(inside.map(s => networkOf(s.location?.network?.ip)).filter(Boolean))].slice(0, 64);
    const rtts = inside.map(s => s.location?.network?.rtt_ms).filter(r => Number.isFinite(r) && r >= 0);
    if (readings.length) checks.push({ name: `device place (${area})`, area, grant: { where: { source: 'device', areas: [circleAround(readings, 50)] } } });
    if (places.length) checks.push({ name: `network place (${area})`, area, grant: { where: { source: 'network', areas: [circleAround(places, 5000)] } } });
    if (nets.length) checks.push({ name: `addresses (${area})`, area, grant: { net: { client: { addresses: { cidrs: nets } } } } });
    if (rtts.length) checks.push({ name: `round trip (${area})`, area, grant: { net: { client: { latency: { max_rtt_ms: Math.min(NET_LIMITS.maxRttMs, Math.max(10, Math.ceil(Math.max(...rtts) * 1.5))) } } } } });
  }
  return checks.slice(0, 64);
}

function tally() { return { should_pass: 0, passed: 0, should_fail: 0, false_passes: 0 }; }
function count(t, should, pass) {
  if (should) { t.should_pass++; if (pass) t.passed++; } else { t.should_fail++; if (pass) t.false_passes++; }
}
const finish = t => ({ ...t, pass_rate: rate(t.passed, t.should_pass), false_pass_rate: rate(t.false_passes, t.should_fail) });

/**
 * The report: per check, its pass rate (passed / should pass) and false-pass rate (passed /
 * should fail), overall and by tag, device and month, with the reasons it failed when it should
 * have passed. Rates are null when there were no samples of that kind.
 */
export function reliabilityReport(samples, checks, { resolved = {} } = {}) {
  const errors = reliabilityCheckErrors(checks);
  if (errors.length) throw new TypeError(errors.join('; '));
  const usable = (Array.isArray(samples) ? samples : []).filter(s => s && Number.isFinite(s.at) && Array.isArray(s.inside));
  return {
    samples: usable.length,
    checks: checks.map(check => {
      const all = tally(); const byTag = {}; const byDevice = {}; const byMonth = {}; const misses = {};
      for (const sample of usable) {
        const should = sample.inside.includes(check.area);
        const { pass, reasons } = runCheck(check, sample, resolved);
        count(all, should, pass);
        for (const tag of sample.tags?.length ? sample.tags : ['untagged']) count(byTag[tag] ||= tally(), should, pass);
        count(byDevice[sample.device ?? 'unknown'] ||= tally(), should, pass);
        count(byMonth[new Date(sample.at * 1000).toISOString().slice(0, 7)] ||= tally(), should, pass);
        if (should && !pass) for (const r of reasons) misses[r] = (misses[r] || 0) + 1;
      }
      const each = group => Object.fromEntries(Object.entries(group).sort(([a], [b]) => a.localeCompare(b)).map(([k, t]) => [k, finish(t)]));
      return { name: check.name, area: check.area, ...finish(all), by_tag: each(byTag), by_device: each(byDevice), by_month: each(byMonth), missed_because: misses };
    })
  };
}
