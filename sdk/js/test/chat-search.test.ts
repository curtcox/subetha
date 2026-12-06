import { describe, expect, it } from "vitest";
import { dateRange, formatSearchQuery, parseSearchQuery, searchIsEmpty, searchMatch, searchPlacesIn } from "../src/chat/index.ts";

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
    for (const q of ["in:@acme", "in:@acme/#ops", "with:@ana", "is:dm", "is:root"]) expect(searchIsEmpty(parseSearchQuery(q)), q).toBe(false);
  });

  it("reads workspace, DM and message-kind qualifiers", () => {
    const q = parseSearchQuery("in:@Acme in:@acme/#Ops in:@home/dev in:#general with:@Ana with:me is:dm is:channel is:root is:system x", NOW);
    expect(q).toMatchObject({
      in: ["general"], workspaces: ["acme"], places: [{ workspace: "acme", channel: "ops" }, { workspace: "home", channel: "dev" }],
      with: ["ana", "me"], is: ["dm", "channel", "root", "system"], errors: [],
    });
    expect(parseSearchQuery("in:@acme in:@acme in:@acme/#ops in:@acme/ops with:@a with:@a").places).toHaveLength(1);
    const bad = parseSearchQuery("in:@-bad in:@acme/#Bad! with:@!! is:pinned", NOW);
    expect(bad.errors).toEqual([
      "in:@-bad isn't a workspace", "in:@acme/#Bad! isn't a channel in a workspace (in:@workspace/#channel)",
      "with:@!! isn't a member handle", "is:pinned (use is:thread, is:root, is:system, is:dm or is:channel)",
    ]);
  });

  it("reads mention and attachment-kind qualifiers", () => {
    const q = parseSearchQuery("mentions:@Ana mentions:me mentions:here mentions:ana to:ME has:image has:Video has:audio has:pdf x", NOW);
    expect(q).toMatchObject({ mentions: ["ana", "me", "here"], toMe: true, has: ["image", "video", "audio", "pdf"], errors: [] });
    expect(parseSearchQuery("x").toMe).toBeUndefined();
    for (const e of ["mentions:me", "to:me", "has:pdf"]) expect(searchIsEmpty(parseSearchQuery(e)), e).toBe(false);
    expect(parseSearchQuery("to:bob mentions:@!! has:gif", NOW).errors).toEqual([
      "to:bob (use to:me)", "mentions:@!! isn't a member handle", "has:gif (use has:link, has:file, has:image, has:video, has:audio or has:pdf)",
    ]);
  });

  it("says where a query looks in each workspace", () => {
    const at = (q: string, ws: string) => searchPlacesIn(parseSearchQuery(q), ws);
    expect(at("deploy", "acme")).toEqual({ everywhere: true });
    expect(at("in:@acme", "acme")).toEqual({ everywhere: true });
    expect(at("in:@acme", "home")).toBeNull();
    expect(at("in:#ops", "home")).toEqual({ channels: ["ops"] });
    expect(at("in:@acme/#ops in:#dev", "acme")).toEqual({ channels: ["dev", "ops"] });
    expect(at("in:@acme/#ops in:#dev", "home")).toEqual({ channels: ["dev"] });
    expect(at("in:@acme/#ops in:@home", "home")).toEqual({ everywhere: true });
    expect(at("in:@acme/#ops", "home")).toBeNull();
  });

  it("writes queries back as text that reads the same", () => {
    const cases = [
      'deploy "rolling back" -staging rel* -"dry run"',
      "in:@acme in:@acme/#ops in:#general from:@ana from:me with:@bob with:me",
      "outage on:2024-05-01", "after:2024-05-01 before:2024-06-01", "during:2024-02", "after:2024-05-01", "before:2024-05-01",
      "has:link has:file is:thread is:root is:system is:dm is:channel",
      "mentions:@ana mentions:me mentions:everyone to:me has:image has:video has:audio has:pdf",
      "10:30 in: https://example.com/x",
    ];
    for (const text of cases) {
      const q = parseSearchQuery(text, NOW);
      expect(q.errors, text).toEqual([]);
      const back = parseSearchQuery(formatSearchQuery(q), NOW);
      expect(back, `${text} → ${formatSearchQuery(q)}`).toEqual(q);
    }
    expect(formatSearchQuery(parseSearchQuery("x in:#ops from:me on:2024-05-01 is:dm", NOW))).toBe("x in:#ops from:me on:2024-05-01 is:dm");
    expect(formatSearchQuery(parseSearchQuery("during:2024-02", NOW))).toBe("after:2024-01-31 before:2024-03-01");
  });
});
