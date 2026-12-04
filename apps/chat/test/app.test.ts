import { describe, expect, it } from "vitest";
import type { ChatChannel, ChatMember, ChatMessage } from "@subetha/sdk/chat";
import { completeReference, permalinkReference } from "../src/composer.tsx";
import { emojiText, searchEmoji } from "../src/emoji.ts";
import { bumpReplies, groupsWith, merge, replace, upsert, viewOf } from "../src/messages.ts";
import { internalRoute, parseRoute, roomTopic, routePath } from "../src/route.ts";

const ID = "01JD5Z0000000000000000000A";
const ID2 = "01JD5Z0000000000000000000B";
const DM = "abcdefghijklmnopqrstuvwxyz";

describe("routes", () => {
  it("parses permalinks (spec/chat.md §7)", () => {
    expect(parseRoute("/chat/")).toEqual({ view: "home" });
    expect(parseRoute("/chat/@acme")).toEqual({ view: "workspace", ws: "acme" });
    expect(parseRoute("/chat/@acme/general")).toEqual({ view: "room", ws: "acme", room: { channel: "general" } });
    expect(parseRoute(`/chat/@acme/general/${ID.toLowerCase()}`)).toEqual({ view: "room", ws: "acme", room: { channel: "general" }, id: ID });
    expect(parseRoute(`/chat/@acme/general/${ID}`, `?reply=${ID2}`)).toEqual({ view: "room", ws: "acme", room: { channel: "general" }, id: ID, reply: ID2 });
    expect(parseRoute(`/chat/@acme/~${DM}/${ID}`)).toEqual({ view: "room", ws: "acme", room: { dm: DM }, id: ID });
    expect(parseRoute("/chat/@acme/General")).toEqual({ view: "home" });
    expect(parseRoute(`/chat/@acme/general`, `?reply=${ID2}`)).toEqual({ view: "room", ws: "acme", room: { channel: "general" } });
  });

  it("round-trips paths", () => {
    for (const p of ["/chat/", "/chat/@acme", "/chat/@acme/general", `/chat/@acme/general/${ID}`, `/chat/@acme/general/${ID}?reply=${ID2}`, `/chat/@acme/~${DM}`]) {
      const u = new URL(p, "https://x.test");
      expect(routePath(parseRoute(u.pathname, u.search))).toBe(p);
    }
  });

  it("names room topics and recognizes links into the app", () => {
    expect(roomTopic("acme", { channel: "general" })).toBe("@acme/c_general");
    expect(roomTopic("acme", { dm: DM })).toBe(`@acme/d_${DM}`);
    expect(internalRoute(`https://x.test/chat/@acme/general/${ID}`, "https://x.test")).toMatchObject({ id: ID });
    expect(internalRoute("/chat/@acme/random", "https://x.test")).toMatchObject({ room: { channel: "random" } });
    expect(internalRoute("https://evil.test/chat/@acme/general", "https://x.test")).toBeNull();
    expect(internalRoute("/console/", "https://x.test")).toBeNull();
  });
});

const msg = (id: string, o: Partial<ChatMessage> = {}): ChatMessage => ({ id, topic: "@acme/c_general", time: 1_700_000_000, kind: "post", reply_count: 0, reactions: [], ...o });

describe("message lists", () => {
  it("builds views from live envelopes", () => {
    const v = viewOf({ id: ID, topic: "@acme/c_general", time: 5, message: "hi @bob", content_type: "text/x-subetha-markdown", chat: { v: 1, kind: "reply", thread: ID2, broadcast: true, mentions: ["bob"] }, from: { account: "acct_x", handle: "alice", kind: "human" } });
    expect(v).toEqual({ id: ID, topic: "@acme/c_general", time: 5, kind: "reply", thread: ID2, broadcast: true, from: { account: "acct_x", handle: "alice", kind: "human" }, message: "hi @bob", content_type: "text/x-subetha-markdown", mentions: ["bob"], reply_count: 0, reactions: [] });
  });

  it("upserts in id order, replaces and merges", () => {
    let list = upsert([], msg(ID2));
    list = upsert(list, msg(ID));
    expect(list.map((m) => m.id)).toEqual([ID, ID2]);
    list = upsert(list, msg(ID, { message: "edited" }));
    expect(list).toHaveLength(2);
    expect(list[0]!.message).toBe("edited");
    expect(replace(list, msg("01JD5Z0000000000000000000C"))).toBe(list);
    expect(merge([msg(ID)], [msg(ID), msg(ID2)]).map((m) => m.id)).toEqual([ID, ID2]);
    expect(bumpReplies(list, ID, 9)[0]).toMatchObject({ reply_count: 1, last_reply_at: 9 });
  });

  it("groups consecutive messages by author", () => {
    const a = msg(ID, { from: { account: "acct_a" } });
    expect(groupsWith(a, msg(ID2, { from: { account: "acct_a" }, time: a.time + 60 }))).toBe(true);
    expect(groupsWith(a, msg(ID2, { from: { account: "acct_b" }, time: a.time + 60 }))).toBe(false);
    expect(groupsWith(a, msg(ID2, { from: { account: "acct_a" }, time: a.time + 600 }))).toBe(false);
    expect(groupsWith(undefined, a)).toBe(false);
  });
});

describe("composer", () => {
  const member = (handle: string, name: string | null = null): ChatMember => ({ account: `acct_${handle}`, handle, name, role: "member", kind: "human", agent: null, joined_at: 0 });
  const channel = (name: string, priv = false): ChatChannel => ({ name, topic: `@acme/c_${name}`, private: priv, description: "", topic_line: "", guidelines: "", created_by: null, created_at: 0, archived: false, member: true, member_count: 1 });
  const data = { ws: "acme", members: [member("alice", "Alice"), member("bob")], channels: [channel("general"), channel("ops", true)] };

  it("completes @members, #channels and :emoji:", () => {
    expect(completeReference("hi @al", data)).toMatchObject({ from: 3, options: [{ label: "@alice", apply: "@alice ", detail: "Alice" }] });
    expect(completeReference("@", data)!.options.map((o) => o.label)).toEqual(["@alice", "@bob", "@here", "@channel", "@everyone"]);
    expect(completeReference("see #o", data)).toMatchObject({ from: 4, options: [{ label: "#ops", detail: "private" }] });
    expect(completeReference(":ta", data)!.options[0]).toMatchObject({ label: ":tada:", detail: "🎉" });
    expect(completeReference(":t", data)).toBeNull();
    expect(completeReference("mail bob@al", data)).toBeNull();
    expect(completeReference("issue a#b", data)).toBeNull();
    expect(completeReference("#zzz", data)).toBeNull();
  });

  it("turns pasted permalinks into references", () => {
    const o = "https://subetha.us";
    expect(permalinkReference(`${o}/chat/@acme/general`, "acme", o)).toBe("#general");
    expect(permalinkReference(`${o}/chat/@acme/general/${ID}`, "acme", o)).toBe(`#general/${ID}`);
    expect(permalinkReference(`${o}/chat/@acme/general/${ID}?reply=${ID2}`, "acme", o)).toBe(`#general/${ID2}`);
    expect(permalinkReference(`${o}/chat/@other/general/${ID}`, "acme", o)).toBe(`#@other/general/${ID}`);
    expect(permalinkReference(`https://elsewhere.test/chat/@acme/general`, "acme", o)).toBeNull();
    expect(permalinkReference(`see ${o}/chat/@acme/general`, "acme", o)).toBeNull();
  });
});

describe("emoji", () => {
  it("resolves shortcodes and searches", () => {
    expect(emojiText(":tada:")).toBe("🎉");
    expect(emojiText(":nope-not-here:")).toBe(":nope-not-here:");
    expect(emojiText("👍")).toBe("👍");
    expect(searchEmoji("thumbs").map((e) => e.name)).toEqual(["thumbsup", "thumbsdown"]);
  });
});
