/**
 * `where.areas`: circles and polygons (spec/evaluation.md §3.4). Split from grants.js, which
 * re-exports distanceMeters and uses the rest.
 */
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const R = 6371008.8;
const rad = d => (d * Math.PI) / 180;

export const CIRCLE_KEYS = new Set(['lat', 'lon', 'radius_m']);
export const POLYGON_KEYS = new Set(['polygon']);
export const CORNER_KEYS = new Set(['lat', 'lon']);
/** A polygon has 3–64 corners; a grant's polygons have at most 256 corners in all. */
export const AREA_LIMITS = Object.freeze({ corners: 64, grantCorners: 256 });

/** Great-circle distance in meters. */
export function distanceMeters(a, b) {
  const dLat = rad(b.lat - a.lat); const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** True when an area entry is a polygon (it is then validated as one). */
export const isPolygon = area => isObject(area) && area.polygon !== undefined;

/** A longitude moved by whole turns into [ref − 180, ref + 180), so polygons may cross the antimeridian. */
const unwrap = (lon, ref) => lon - 360 * Math.floor((lon - ref + 180) / 360);

function unknownKeys(value, allowed, path, errors) {
  if (!isObject(value)) { errors.push(`${path} must be an object`); return false; }
  for (const key of Object.keys(value)) if (!allowed.has(key)) errors.push(`${path}.${key} is not a known constraint`);
  return true;
}

function checkLatLon(p, path, errors) {
  if (!(Number.isFinite(p.lat) && p.lat >= -90 && p.lat <= 90)) errors.push(`${path}.lat must be between -90 and 90`);
  if (!(Number.isFinite(p.lon) && p.lon >= -180 && p.lon <= 180)) errors.push(`${path}.lon must be between -180 and 180`);
}

/** Validate `where.areas` or an area list's `areas` (the caller checks it is a list of the right length). */
export function validateAreas(areas, path, errors, maxCorners = AREA_LIMITS.grantCorners) {
  let corners = 0;
  areas.forEach((a, i) => {
    const ap = `${path}[${i}]`;
    if (!isPolygon(a)) {
      if (!unknownKeys(a, CIRCLE_KEYS, ap, errors)) return;
      checkLatLon(a, ap, errors);
      if (!(Number.isFinite(a.radius_m) && a.radius_m >= 10 && a.radius_m <= 20037508)) errors.push(`${ap}.radius_m must be between 10 and 20,037,508`);
      return;
    }
    if (!unknownKeys(a, POLYGON_KEYS, ap, errors)) return;
    const poly = a.polygon;
    if (!Array.isArray(poly) || poly.length < 3 || poly.length > AREA_LIMITS.corners) { errors.push(`${ap}.polygon must be a list of 3–${AREA_LIMITS.corners} corners`); return; }
    corners += poly.length;
    let valid = true;
    poly.forEach((p, j) => {
      const before = errors.length;
      if (unknownKeys(p, CORNER_KEYS, `${ap}.polygon[${j}]`, errors)) checkLatLon(p, `${ap}.polygon[${j}]`, errors);
      if (errors.length !== before) valid = false;
    });
    if (!valid) return;
    const lons = poly.map(p => unwrap(p.lon, poly[0].lon));
    if (Math.max(...lons) - Math.min(...lons) >= 180) errors.push(`${ap}.polygon must span less than 180° of longitude`);
  });
  if (corners > maxCorners) errors.push(`${path} may have at most ${maxCorners} polygon corners in all`);
}

/** Even-odd test on the plate carrée plane, longitudes unwrapped around the first corner. */
function insidePolygon(poly, loc) {
  const ref = poly[0].lon; const x = unwrap(loc.lon, ref); const y = loc.lat;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = unwrap(poly[i].lon, ref); const ay = poly[i].lat;
    const bx = unwrap(poly[j].lon, ref); const by = poly[j].lat;
    if ((ay > y) !== (by > y) && x < ax + ((y - ay) * (bx - ax)) / (by - ay)) inside = !inside;
  }
  return inside;
}

/**
 * Meters from the location to the polygon's nearest edge, on a flat map centred on the location
 * (x scaled by the cosine of its latitude). Exact enough for accuracy circles of a few km.
 */
function edgeDistance(poly, loc) {
  const ref = poly[0].lon; const kx = rad(1) * R * Math.cos(rad(loc.lat)); const ky = rad(1) * R;
  const px = unwrap(loc.lon, ref) * kx; const py = loc.lat * ky;
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = unwrap(poly[i].lon, ref) * kx - px; const ay = poly[i].lat * ky - py;
    const bx = unwrap(poly[j].lon, ref) * kx - px; const by = poly[j].lat * ky - py;
    const dx = bx - ax; const dy = by - ay; const len = dx * dx + dy * dy;
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len));
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

/**
 * Does a location match one area? `slack` is the device's accuracy (0 for network locations):
 * a circle needs distance + slack ≤ radius, a polygon needs the location inside and at least
 * slack meters from every edge.
 */
export function areaMatches(area, loc, slack) {
  if (!isPolygon(area)) return distanceMeters(area, loc) + slack <= area.radius_m;
  if (!insidePolygon(area.polygon, loc)) return false;
  return slack === 0 || edgeDistance(area.polygon, loc) >= slack;
}

/** Plain English for one area. */
export function describeArea(a) {
  if (isPolygon(a)) { const p = a.polygon[0]; return `inside a ${a.polygon.length}-corner area starting at ${p.lat},${p.lon}`; }
  return `within ${a.radius_m >= 1000 ? `${+(a.radius_m / 1000).toFixed(1)} km` : `${a.radius_m} m`} of ${a.lat},${a.lon}`;
}
