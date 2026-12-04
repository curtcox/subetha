// Properties of the chat profile beyond the conformance vectors (spec/vectors/chat).
import { describe, expect, it } from "vitest";
import { extractRefs, mentionsOf, parse, toPlainText, validateChatEvent, isReaction } from "../src/chat/index.ts";
import { validateEnvelope } from "../src/protocol/index.ts";

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
const ALPHABET = ["a", "B", "1", " ", "\n", "*", "_", "~", "`", "[", "]", "(", ")", "@", "#", ":", "/", ">", "-", "\\", "h", "https://e.com", "01JD5A2Z3K8Q9V6X7W4T1R0S2N", "é", "🎉", "```", "1. "];
const fuzz = (n: number) => Array.from({ length: n }, () => ALPHABET[Math.floor(rand() * ALPHABET.length)]).join("");

describe("SubEtha Markdown properties", () => {
  it("never throws, and extracted references are well formed", () => {
    for (let i = 0; i < 3000; i++) {
      const src = fuzz(1 + Math.floor(rand() * 60));
      const ast = parse(src);
      const refs = extractRefs(ast);
      for (const m of refs.mentions) expect(m).toMatch(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/);
      for (const c of refs.channels) expect(c).toMatch(/^(?:@[a-z0-9-]+\/)?[a-z][a-z0-9_-]*$/);
      expect(typeof toPlainText(ast)).toBe("string");
      expect(validateEnvelope({ topic: "@acme/c_x", message: "x", chat: { v: 1, kind: "post", mentions: refs.mentions.slice(0, 64) } })).toEqual([]);
    }
  });
  it("text without markup round-trips through plain text", () => {
    for (const s of ["hello world", "one\ntwo", "a, b. c!", "héllo 日本"]) expect(toPlainText(parse(s))).toBe(s);
  });
  it("a large message parses quickly", () => {
    const big = ("**a** @bob #general :tada: [x](https://e.com) `c` ").repeat(70).slice(0, 4096);
    const t = performance.now();
    parse(big);
    expect(performance.now() - t).toBeLessThan(200);
  });
  it("mentionsOf is sorted and unique", () => expect(mentionsOf("@zed @Amy @zed @here")).toEqual(["amy", "here", "zed"]));
});

describe("chat events", () => {
  it("reactions", () => {
    for (const ok of [":tada:", "🎉", "👍🏽", "🇺🇸", "1️⃣", "❤️"]) expect(isReaction(ok), ok).toBe(true);
    for (const bad of ["", "ok", ":tada: ", ":30:", "🎉 🎉", "a🎉", "x".repeat(70)]) expect(isReaction(bad), bad).toBe(false);
  });
  it("a valid post passes", () => expect(validateChatEvent({ topic: "@acme/c_x", message: "hi", chat: { v: 1, kind: "post" } })).toEqual([]));
});
