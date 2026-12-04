import { describe, expect, it } from "vitest";
import { dateRange, parseSearchQuery, searchIsEmpty, searchMatch } from "../src/chat/index.ts";

const NOW = Date.UTC(2026, 11, 4, 15, 0, 0); // 2026-12-04T15:00Z
const day = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 1000;

describe("search queries (spec/chat.md §10.2)", () => {
  it("reads words, phrases, exclusions and prefixes", () => {
    const q = parseSearchQuery('deploy "rolling back" -staging rel* -"dry run" a*', NOW);
    expect(q.terms).toEqual([
      { text: "deploy" }, { text: "rolling back", phrase: true }, { text: "staging", negate: true },
      { text: "rel", prefix: true }, { text: "dry run", phrase: true, negate: true }, { text: "a" },
    ]);
    expect(q.errors).toEqual([]);
  });

  it("reads modifiers", () => {
    const q = parseSearchQuery("in:#ops in:General from:@alice from:me has:link has:FILE is:thread outage", NOW);
    expect(q).toMatchObject({ in: ["ops", "general"], from: ["alice", "me"], has: ["link", "file"], is: ["thread"], terms: [{ text: "outage" }] });
  });

  it("narrows by UTC dates", () => {
    expect(parseSearchQuery("before:2024-05-01", NOW)).toMatchObject({ until: day(2024, 5, 1) });
    expect(parseSearchQuery("after:2024-05-01", NOW)).toMatchObject({ since: day(2024, 5, 2) });
    expect(parseSearchQuery("on:2024-05-01", NOW)).toMatchObject({ since: day(2024, 5, 1), until: day(2024, 5, 2) });
    expect(parseSearchQuery("during:2024-02", NOW)).toMatchObject({ since: day(2024, 2, 1), until: day(2024, 3, 1) });
    expect(parseSearchQuery("during:2024 before:2024-03-01", NOW)).toMatchObject({ since: day(2024, 1, 1), until: day(2024, 3, 1) });
    expect(parseSearchQuery("on:yesterday", NOW)).toMatchObject({ since: day(2026, 12, 3), until: day(2026, 12, 4) });
    expect(dateRange("2024-02-30")).toBeNull();
    expect(parseSearchQuery("after:2024-05-02 before:2024-05-01", NOW).errors).toEqual(["the dates leave no time to search"]);
  });

  it("reports bad modifiers and searches unknown key:value words as text", () => {
    const q = parseSearchQuery("has:gif is:pinned before:soon https://example.com/x 10:30 in:", NOW);
    expect(q.errors).toHaveLength(3);
    expect(q.terms.map((t) => t.text)).toEqual(["https://example.com/x", "10:30", "in:"]);
  });

  it("builds FTS5 expressions that treat everything as text", () => {
    expect(searchMatch(parseSearchQuery('deploy "rolling back" rel*').terms)).toEqual({ match: '"deploy" AND "rolling back" AND "rel"*', exclude: null });
    expect(searchMatch(parseSearchQuery("deploy -staging -prod").terms)).toEqual({ match: '("deploy") NOT ("staging" OR "prod")', exclude: '"staging" OR "prod"' });
    expect(searchMatch(parseSearchQuery("-staging").terms)).toEqual({ match: null, exclude: '"staging"' });
    expect(searchMatch(parseSearchQuery('OR NEAR say"hi').terms).match).toBe('"OR" AND "NEAR" AND "sayhi"');
  });

  it("knows an empty search", () => {
    expect(searchIsEmpty(parseSearchQuery("  -x  ***"))).toBe(true);
    expect(searchIsEmpty(parseSearchQuery("from:@bob"))).toBe(false);
  });
});
