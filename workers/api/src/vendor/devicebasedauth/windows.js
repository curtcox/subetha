/**
 * Time windows (spec/evaluation.md §3.3): validation, local time in a zone, and the window test.
 * Split from grants.js (which re-exports it) so hours lists (named-lists.js) share it.
 */
export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const WINDOW_KEYS = new Set(['days', 'from', 'to']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** True when the IANA zone is known to this runtime. */
export function validTimeZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return typeof tz === 'string' && tz.length > 0; } catch { return false; }
}

/** Validate a list of 1–max windows at `path`, adding messages to `errors`. */
export function validateWindows(windows, path, errors, max) {
  if (!Array.isArray(windows) || windows.length === 0 || windows.length > max) { errors.push(`${path} must be a list of 1–${max} windows`); return; }
  windows.forEach((w, i) => {
    const wp = `${path}[${i}]`;
    if (!isObject(w)) { errors.push(`${wp} must be an object`); return; }
    for (const key of Object.keys(w)) if (!WINDOW_KEYS.has(key)) errors.push(`${wp}.${key} is not a known constraint`);
    if (w.days !== undefined && (!Array.isArray(w.days) || w.days.length === 0 || w.days.some(d => !DAYS.includes(d)))) errors.push(`${wp}.days must list days from ${DAYS.join(', ')}`);
    // typeof first: RegExp.test would coerce ["08:00"] to "08:00".
    if (typeof w.from !== 'string' || !TIME.test(w.from) || w.from === '24:00') errors.push(`${wp}.from must be HH:MM (00:00–23:59)`);
    if (typeof w.to !== 'string' || !TIME.test(w.to)) errors.push(`${wp}.to must be HH:MM (00:00–24:00)`);
    if (w.from === w.to) errors.push(`${wp} from and to must differ`);
  });
}

/** Local weekday and minutes since midnight at an instant in a zone. */
export function localTime(nowSeconds, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(nowSeconds * 1000)).map(p => [p.type, p.value]));
  return { day: DAYS.indexOf(parts.weekday.toLowerCase().slice(0, 3)), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

/** Is an instant inside a window? Overnight windows (from > to) belong to the day they start on. */
export function inWindow(window, local) {
  const days = window.days || DAYS;
  const from = minutes(window.from); const to = window.to === '24:00' ? 1440 : minutes(window.to);
  const today = DAYS[local.day]; const yesterday = DAYS[(local.day + 6) % 7];
  if (from < to) return days.includes(today) && local.minutes >= from && local.minutes < to;
  return (days.includes(today) && local.minutes >= from) || (days.includes(yesterday) && local.minutes < to);
}
