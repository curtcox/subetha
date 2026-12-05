import { describe, expect, it } from "vitest";
import { parseInviteLink, type ChatChannel, type ChatMember, type ChatMessage } from "@subetha/sdk/chat";
import { completeReference, permalinkReference } from "../src/composer.tsx";
import { emojiText, emojiView, searchEmoji, unknownShortcode } from "../src/emoji.ts";
import { firstLink } from "../src/markdown.tsx";
import { fitWithin, formatDuration, formatSize, kindOf, relayFile } from "../src/media.ts";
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

  it("opens invite links (spec/chat.md §3.2) and parses pasted ones", () => {
    expect(parseRoute("/join/@acme/inv_abc234")).toEqual({ view: "join", ws: "acme", code: "inv_abc234" });
    expect(parseRoute("/join/acme/inv_abc234/")).toEqual({ view: "join", ws: "acme", code: "inv_abc234" });
    expect(parseRoute("/join/@acme/nope")).toEqual({ view: "home" });
    expect(routePath({ view: "join", ws: "acme", code: "inv_abc234" })).toBe("/join/@acme/inv_abc234");
    expect(internalRoute("https://x.test/join/@acme/inv_abc234", "https://x.test")).toEqual({ view: "join", ws: "acme", code: "inv_abc234" });
    expect(parseInviteLink("https://subetha.us/join/@acme/inv_abc234")).toEqual({ workspace: "acme", code: "inv_abc234" });
    expect(parseInviteLink("  https://subetha.us/join/@Acme/inv_abc234?format=json ")).toEqual({ workspace: "acme", code: "inv_abc234" });
    expect(parseInviteLink("/join/acme/inv_abc234")).toEqual({ workspace: "acme", code: "inv_abc234" });
    expect(parseInviteLink("@acme inv_abc234")).toEqual({ workspace: "acme", code: "inv_abc234" });
    expect(parseInviteLink("inv_abc234")).toBeNull();
    expect(parseInviteLink("https://subetha.us/chat/@acme")).toBeNull();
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
  const data = { ws: "acme", members: [member("alice", "Alice"), member("bob")], channels: [channel("general"), channel("ops", true)], emoji: new Map([["tacocat", "https://x.test/file/e1/tacocat.png"]]) };

  it("completes @members, #channels and :emoji:", () => {
    expect(completeReference("hi @al", data)).toMatchObject({ from: 3, options: [{ label: "@alice", apply: "@alice ", detail: "Alice" }] });
    expect(completeReference("@", data)!.options.map((o) => o.label)).toEqual(["@alice", "@bob", "@here", "@channel", "@everyone"]);
    expect(completeReference("see #o", data)).toMatchObject({ from: 4, options: [{ label: "#ops", detail: "private" }] });
    expect(completeReference(":ta", data)!.options[0]).toMatchObject({ label: ":tacocat:", detail: "custom" });
    expect(completeReference(":tad", data)!.options[0]).toMatchObject({ label: ":tada:", detail: "🎉" });
    expect(completeReference(":t", data)).toBeNull();
    expect(completeReference("mail bob@al", data)).toBeNull();
    expect(completeReference("issue a#b", data)).toBeNull();
    expect(completeReference("#zzz", data)).toBeNull();
  });

  it("completes /commands at the start of a message", () => {
    const cmds = { ...data, commands: [{ name: "deploy", usage: "<staging|prod>", description: "Deploy the app" }, { name: "remind", usage: "WHEN TEXT", description: "Remind yourself" }] };
    expect(completeReference("/de", cmds)).toMatchObject({ from: 0, options: [{ label: "/deploy", apply: "/deploy ", detail: "<staging|prod>", info: "Deploy the app" }] });
    expect(completeReference("/", cmds)!.options.map((o) => o.label)).toEqual(["/deploy", "/remind"]);
    expect(completeReference("/zz", cmds)).toBeNull();
    expect(completeReference("run /de", cmds)).toBeNull();
    expect(completeReference("/deploy pr", cmds)).toBeNull();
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
    expect(searchEmoji("thumbs").map((e) => e.name)).toEqual(["+1", "-1"]);
    expect(searchEmoji("party", new Map([["partyparrot", "u"], ["parrot", "v"]])).map((e) => e.name).slice(0, 2)).toEqual(["partyparrot", "partying_face"]);
  });

  it("prefers custom emoji and spots unknown shortcodes", () => {
    const custom = new Map([["shipit", "https://x.test/file/e2/shipit.gif"], ["rocket", "https://x.test/file/e3/rocket.png"]]);
    expect(emojiView(":shipit:", custom)).toEqual({ kind: "custom", name: "shipit", url: "https://x.test/file/e2/shipit.gif" });
    expect(emojiView(":rocket:", custom)).toMatchObject({ kind: "custom" });
    expect(emojiView(":rocket:")).toEqual({ kind: "text", text: "🚀", name: "rocket" });
    expect(unknownShortcode("shipit", custom)).toBe(false);
    expect(unknownShortcode("smile", custom)).toBe(false);
    expect(unknownShortcode("brand_new", custom)).toBe(true);
  });
});

describe("media", () => {
  it("formats and classifies", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(3723)).toBe("1:02:03");
    expect(kindOf("video/webm")).toBe("video");
    expect(kindOf("application/pdf")).toBe("file");
    expect(fitWithin(800, 400, 128)).toEqual({ width: 128, height: 64 });
    expect(fitWithin(20, 10, 128)).toEqual({ width: 20, height: 10 });
  });

  it("shows only this relay's files inline", () => {
    const o = "https://x.test";
    expect(relayFile("https://x.test/file/abc/a.png", o)).toBe(true);
    expect(relayFile("https://evil.test/file/abc/a.png", o)).toBe(false);
    expect(relayFile("https://x.test/elsewhere/a.png", o)).toBe(false);
    expect(relayFile(undefined, o)).toBe(false);
  });

  it("finds the first outside link for a preview", () => {
    const o = "https://x.test";
    expect(firstLink("see https://example.com/a and https://b.test", o)).toBe("https://example.com/a");
    expect(firstLink("[docs](https://docs.example.com) ok", o)).toBe("https://docs.example.com");
    expect(firstLink("internal https://x.test/chat/@acme/general only", o)).toBeNull();
    expect(firstLink("> quoted https://q.example.com", o)).toBe("https://q.example.com");
    expect(firstLink("`https://code.example.com`", o)).toBeNull();
  });
});
