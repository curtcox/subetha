import { describe, expect, it } from "vitest";
import { escapeXml } from "../src/markup.ts";

describe("escapeXml", () => {
  it("escapes the five markup characters", () => {
    expect(escapeXml(`<a href="x">Tom & Jerry's</a> ✓`)).toBe("&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt; ✓");
  });

  it("drops the characters XML 1.0 forbids and keeps tab and newline", () => {
    expect(escapeXml("a\u0000b\u0008c\td\ne\u000Bf\uFFFEg & h")).toBe("abc\td\nefg &amp; h");
  });
});
