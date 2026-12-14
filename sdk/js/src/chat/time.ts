// Natural-language reminder time parser (CHAT_PLAN.md §9). Pure, deterministic, UTC-based
// when no timezone offset is specified. Accepts relative durations ("in 20 minutes", "1h30m"),
// relative days ("tomorrow at 9am", "today 17:30", "tonight"), weekdays ("next monday at 10am",
// "friday"), time-of-day ("at 5pm", "at noon"), and ISO 8601 / RFC 3339 timestamps.

const UNITS: Record<string, number> = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, wk: 604800, wks: 604800, week: 604800, weeks: 604800,
};

const DAYS: Record<string, number> = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6,
};

const PART_HOURS: Record<string, [number, number]> = {
  morning: [9, 0],
  noon: [12, 0],
  midday: [12, 0],
  afternoon: [14, 0],
  evening: [18, 0],
  night: [20, 0],
  midnight: [0, 0],
};

function parseClock(s: string): { hour: number; minute: number } | null {
  const low = s.trim().toLowerCase();
  if (PART_HOURS[low]) {
    const [hour, minute] = PART_HOURS[low]!;
    return { hour, minute };
  }
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i.exec(low);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] !== undefined ? Number(m[2]) : 0;
  const meridiem = m[3]?.toLowerCase();
  if (minute > 59) return null;
  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "am") hour = hour === 12 ? 0 : hour;
    else hour = hour === 12 ? 12 : hour + 12;
  } else {
    // Bare number without :mm or am/pm isn't a clock time (avoid matching "tomorrow 3 apples")
    if (m[2] === undefined) return null;
    if (hour > 23) return null;
  }
  return { hour, minute };
}

function utcDayAt(baseMs: number, addDays: number, hour: number, minute: number): number {
  const d = new Date(baseMs);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + addDays, hour, minute, 0) / 1000);
}

/**
 * Parses a natural-language time expression into Unix seconds, or null if not recognized.
 * Relative day/clock expressions default to 09:00 UTC when no time of day is supplied.
 */
export function parseNaturalTime(input: string, nowMs = Date.now()): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const nowS = Math.floor(nowMs / 1000);

  // 1. ISO / RFC 3339 timestamp
  if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }

  // 2. Relative duration: "in 20 minutes", "in 1 hour 30 minutes", "in a week", "2h30m", "20m"
  const rel = trimmed.replace(/^in\s+/i, "");
  const hadIn = /^in\s+/i.test(trimmed);
  if (hadIn) {
    const single = /^(?:a|an)\s+(sec|second|min|minute|hr|hour|day|week)$/i.exec(rel);
    if (single) return nowS + UNITS[single[1]!.toLowerCase()]!;
  }
  const durTokenRe = /(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)(?=$|[\s,\d])/gi;
  let totalSec = 0;
  let matched = 0;
  const leftover = rel.replace(durTokenRe, (_, n: string, u: string) => {
    totalSec += Number(n) * UNITS[u.toLowerCase()]!;
    matched++;
    return "";
  }).replace(/[\s,]+|\band\b/gi, "");
  if (matched > 0 && leftover === "") return nowS + totalSec;

  const low = trimmed.toLowerCase();

  // 3. "tonight" (20:00 UTC today, or tomorrow if past)
  if (low === "tonight") {
    const t = utcDayAt(nowMs, 0, 20, 0);
    return t > nowS ? t : utcDayAt(nowMs, 1, 20, 0);
  }

  // 4. "next week" (+7 days at 09:00 UTC)
  if (low === "next week") return utcDayAt(nowMs, 7, 9, 0);

  // 5. "today [at <clock>]" or "tomorrow [at <clock>]"
  const relDay = /^(today|tomorrow|tmrw)(?:\s+(?:at\s+)?(.+))?$/i.exec(low);
  if (relDay) {
    const add = relDay[1] === "today" ? 0 : 1;
    if (!relDay[2]) {
      return add === 0 ? null : utcDayAt(nowMs, 1, 9, 0);
    }
    const clk = parseClock(relDay[2]);
    if (!clk) return null;
    return utcDayAt(nowMs, add, clk.hour, clk.minute);
  }

  // 6. "[next|this] <weekday> [at <clock>]"
  const wk = /^(?:(next|this)\s+)?(sun|sunday|mon|monday|tue|tues|tuesday|wed|weds|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday)(?:\s+(?:at\s+)?(.+))?$/i.exec(low);
  if (wk) {
    const targetDow = DAYS[wk[2]!.toLowerCase()]!;
    const clk = wk[3] ? parseClock(wk[3]) : { hour: 9, minute: 0 };
    if (!clk) return null;
    const curDow = new Date(nowMs).getUTCDay();
    let delta = (targetDow - curDow + 7) % 7;
    if (wk[1] === "next") {
      delta = delta === 0 ? 7 : delta;
    } else if (delta === 0) {
      // Same weekday: if time already passed today, advance a week.
      if (utcDayAt(nowMs, 0, clk.hour, clk.minute) <= nowS) delta = 7;
    }
    return utcDayAt(nowMs, delta, clk.hour, clk.minute);
  }

  // 7. "at <clock>" (today if still in the future, else tomorrow)
  const atClock = /^at\s+(.+)$/i.exec(low);
  if (atClock) {
    const clk = parseClock(atClock[1]!);
    if (!clk) return null;
    const today = utcDayAt(nowMs, 0, clk.hour, clk.minute);
    return today > nowS ? today : utcDayAt(nowMs, 1, clk.hour, clk.minute);
  }

  return null;
}

const CLOCK_PAT = "(?:\\d{1,2}:\\d{2}(?:\\s*(?:am|pm))?|\\d{1,2}\\s*(?:am|pm)|morning|noon|midday|afternoon|evening|night|midnight)";
const DAY_PAT = "(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:s|nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)";
const UNIT_PAT = "(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w)";

const PREFIX_PATTERNS: RegExp[] = [
  // ISO timestamp: "at 2026-12-25T09:00Z text" or "2026-12-25 09:00 text"
  /^(?:at\s+)?(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\s+([\s\S]+)$/i,
  // Relative "in a/an <unit> text"
  new RegExp(`^(in\\s+(?:a|an)\\s+${UNIT_PAT})\\s+([\\s\\S]+)$`, "i"),
  // Relative compound duration: "in 1h 30m text", "in 20 minutes text", "2h30m text", "20m text"
  new RegExp(`^((?:in\\s+)?\\d+\\s*${UNIT_PAT}(?:(?:\\s*,?\\s*(?:and\\s+)?|\\s*)\\d+\\s*${UNIT_PAT})*)\\s+([\\s\\S]+)$`, "i"),
  // "tomorrow/today [at <clock>] text"
  new RegExp(`^((?:today|tomorrow|tmrw)(?:\\s+(?:at\\s+)?${CLOCK_PAT})?)\\s+([\\s\\S]+)$`, "i"),
  // "tonight text" or "next week text"
  /^(tonight|next\s+week)\s+([\s\S]+)$/i,
  // "[next|this] <weekday> [at <clock>] text"
  new RegExp(`^((?:(?:next|this)\\s+)?${DAY_PAT}(?:\\s+(?:at\\s+)?${CLOCK_PAT})?)\\s+([\\s\\S]+)$`, "i"),
  // "at <clock> text"
  new RegExp(`^(at\\s+${CLOCK_PAT})\\s+([\\s\\S]+)$`, "i"),
];

/**
 * Extracts a leading natural-language time expression and the remaining reminder text from a
 * `/remind` argument string (e.g. `"tomorrow at 9am ship release"` → `{ at, text: "ship release" }`).
 */
export function parseNaturalTimePrefix(input: string, nowMs = Date.now()): { at: number; text: string } | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  for (const re of PREFIX_PATTERNS) {
    const m = re.exec(trimmed);
    if (!m) continue;
    const expr = m[1]!;
    const text = m[2]!.trim();
    if (!text) continue;
    const at = parseNaturalTime(expr, nowMs);
    if (at !== null) return { at, text };
  }
  return null;
}
