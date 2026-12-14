import { describe, expect, it } from "vitest";
import { parseNaturalTime, parseNaturalTimePrefix } from "../src/chat/time.ts";

// Fixed reference: Wednesday, 2026-12-09T14:00:00Z
const NOW = Date.UTC(2026, 11, 9, 14, 0, 0);
const NOW_S = Math.floor(NOW / 1000);

describe("natural-language reminder times", () => {
  it("parses relative single and compound durations", () => {
    expect(parseNaturalTime("in 20 minutes", NOW)).toBe(NOW_S + 20 * 60);
    expect(parseNaturalTime("in 1 hour 30 minutes", NOW)).toBe(NOW_S + 90 * 60);
    expect(parseNaturalTime("2h30m", NOW)).toBe(NOW_S + 150 * 60);
    expect(parseNaturalTime("in a day", NOW)).toBe(NOW_S + 86400);
    expect(parseNaturalTime("in an hour", NOW)).toBe(NOW_S + 3600);
    expect(parseNaturalTime("in 2 weeks", NOW)).toBe(NOW_S + 14 * 86400);
  });

  it("parses relative days, times of day, and weekdays", () => {
    expect(parseNaturalTime("tomorrow", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 10, 9, 0, 0) / 1000));
    expect(parseNaturalTime("tomorrow at 9:30am", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 10, 9, 30, 0) / 1000));
    expect(parseNaturalTime("tomorrow afternoon", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 10, 14, 0, 0) / 1000));
    expect(parseNaturalTime("today at 5pm", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 9, 17, 0, 0) / 1000));
    expect(parseNaturalTime("tonight", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 9, 20, 0, 0) / 1000));
    // 14:00 -> "at 5pm" is today 17:00; "at 9am" already passed so tomorrow 09:00.
    expect(parseNaturalTime("at 5pm", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 9, 17, 0, 0) / 1000));
    expect(parseNaturalTime("at 9am", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 10, 9, 0, 0) / 1000));
    // Wednesday 2026-12-09 -> Friday is 2026-12-11; next Monday is 2026-12-14; next Wednesday is 2026-12-16.
    expect(parseNaturalTime("friday at 10am", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 11, 10, 0, 0) / 1000));
    expect(parseNaturalTime("next monday", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 14, 9, 0, 0) / 1000));
    expect(parseNaturalTime("next wednesday at noon", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 16, 12, 0, 0) / 1000));
    expect(parseNaturalTime("next week", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 16, 9, 0, 0) / 1000));
    expect(parseNaturalTime("2026-12-25T09:00:00Z", NOW)).toBe(Math.floor(Date.UTC(2026, 11, 25, 9, 0, 0) / 1000));
    expect(parseNaturalTime("someday maybe", NOW)).toBeNull();
  });

  it("extracts leading time expressions from /remind text", () => {
    expect(parseNaturalTimePrefix("tomorrow at 9am ship release", NOW)).toEqual({
      at: Math.floor(Date.UTC(2026, 11, 10, 9, 0, 0) / 1000),
      text: "ship release",
    });
    expect(parseNaturalTimePrefix("in 1 hour 30 minutes check deploy", NOW)).toEqual({
      at: NOW_S + 90 * 60,
      text: "check deploy",
    });
    expect(parseNaturalTimePrefix("next monday standup", NOW)).toEqual({
      at: Math.floor(Date.UTC(2026, 11, 14, 9, 0, 0) / 1000),
      text: "standup",
    });
    expect(parseNaturalTimePrefix("at 5pm wrap up", NOW)).toEqual({
      at: Math.floor(Date.UTC(2026, 11, 9, 17, 0, 0) / 1000),
      text: "wrap up",
    });
    expect(parseNaturalTimePrefix("not a time hello", NOW)).toBeNull();
  });
});
