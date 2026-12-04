import { describe, expect, it } from "vitest";
import { CUSTOM_EMOJI_RE, EMOJI_GROUPS, emojiForShortcode, isSystemShortcode, searchSystemEmoji, systemEmoji } from "../src/chat/index.ts";

describe("system emoji set", () => {
  it("covers Unicode emoji with Markdown-valid shortcodes", () => {
    const all = systemEmoji();
    expect(all.length).toBeGreaterThan(1800);
    expect(EMOJI_GROUPS).not.toContain("component");
    const seen = new Set<string>();
    for (const e of all) {
      expect(EMOJI_GROUPS).toContain(e.group);
      for (const n of e.names) {
        expect(n).toMatch(/^[a-z0-9_+-]{1,64}$/);
        expect(n).not.toMatch(/^\d+$/); // `:100:` isn't a shortcode in SubEtha Markdown
        expect(seen.has(n)).toBe(false);
        seen.add(n);
      }
    }
  });

  it("resolves Slack and GitHub shortcodes", () => {
    expect(emojiForShortcode("tada")?.emoji).toBe("🎉");
    expect(emojiForShortcode(":+1:")?.name).toBe("+1");
    expect(emojiForShortcode("thumbsup")?.emoji).toBe(emojiForShortcode("+1")?.emoji);
    expect(emojiForShortcode("rocket")?.group).toBe("travel-places");
    expect(isSystemShortcode("heart")).toBe(true);
    expect(isSystemShortcode("partyparrot")).toBe(false);
  });

  it("searches shortcodes, then keywords", () => {
    expect(searchSystemEmoji("tad")[0]!.name).toBe("tada");
    expect(searchSystemEmoji("celebrat").map((e) => e.name)).toContain("tada");
    expect(searchSystemEmoji("", 5)).toHaveLength(5);
  });

  it("names custom emoji", () => {
    for (const ok of ["partyparrot", "ship-it", "a_b", "+2"]) expect(CUSTOM_EMOJI_RE.test(ok)).toBe(true);
    for (const bad of ["100", "Party", "a b", "", "x".repeat(65)]) expect(CUSTOM_EMOJI_RE.test(bad)).toBe(false);
  });
});
