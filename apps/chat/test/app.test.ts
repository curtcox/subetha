import { describe, expect, it } from "vitest";
import { parseInviteLink, type ChatChannel, type ChatMember, type ChatMessage } from "@subetha/sdk/chat";
import { applyFormat, completeReference, permalinkReference } from "../src/composer.tsx";
import { applySkinTone, emojiCodepoints, emojiImageUrl, emojiText, emojiView, searchEmoji, supportsSkinTone, unknownShortcode, withSkinTone } from "../src/emoji.ts";
import { firstLink } from "../src/markdown.tsx";
import { fitWithin, formatDuration, formatSize, kindOf, prepareAttachment, relayFile } from "../src/media.ts";
import { computeVirtualWindow, findNewMessagesIndex, firstMessageOnOrAfter, parseLocalDateMs, ulidFloorForDate, ulidFloorForTime } from "../src/list.ts";
import { addOutboxItem, isNetworkError, loadOutbox, outboxForRoom, removeOutboxItem, saveOutbox } from "../src/outbox.ts";
import { availableLocales, EN, registerLocale, setLocale, t } from "../src/strings.ts";
import { base64urlEncode, generateDeviceKey, verifyEnvelope } from "@subetha/sdk";
import { BROWSER_SEED_KEY, buildSignedChatEnvelope, loadBrowserDeviceKey } from "../src/auth.ts";
import { collectRoomFiles, filterRoomFiles, safeBookmarkUrl } from "../src/gallery.ts";
import { bumpReplies, groupsWith, merge, replace, upsert, viewOf } from "../src/messages.ts";
import { internalRoute, parseRoute, roomTopic, routePath, withoutSearch } from "../src/route.ts";
import { channelNameProblem } from "../src/sidebar.tsx";
import { channelNameOf } from "../src/store/invites.ts";
import { addFilter, filterGroups, removeChip, searchChips } from "../src/search-filters.ts";

const ID = "01JD5Z0000000000000000000A";
const ID2 = "01JD5Z0000000000000000000B";
const DM = "abcdefghijklmnopqrstuvwxyz";

describe("new channel names", () => {
  it("are tidied as the relay stores them", () => {
    expect([" #Plans ", "team_a-1"].map(channelNameOf)).toEqual(["plans", "team_a-1"]);
  });
  it("say what the relay would refuse", () => {
    for (const ok of ["", "#Plans", "a", "team_a-1", "a".repeat(62)]) expect(channelNameProblem(ok), ok).toBe("");
    for (const bad of ["2027", "two words", "plans-", "café", "a".repeat(63)]) expect(channelNameProblem(bad), bad).toContain("Start with a letter");
  });
});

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
    expect(internalRoute("https://x.test/join/@acme/inv_abc234", ["https://x.test"])).toEqual({ view: "join", ws: "acme", code: "inv_abc234" });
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
    expect(internalRoute(`https://x.test/chat/@acme/general/${ID}`, ["https://x.test"])).toMatchObject({ id: ID });
    expect(internalRoute("/chat/@acme/random", ["https://x.test"])).toMatchObject({ room: { channel: "random" } });
    expect(internalRoute("https://evil.test/chat/@acme/general", ["https://x.test"])).toBeNull();
    expect(internalRoute("/console/", ["https://x.test"])).toBeNull();
    // An app on its own origin opens its own links and the relay's.
    const both = ["https://chat.x.test", "https://x.test"];
    for (const o of both) expect(internalRoute(`${o}/chat/@acme/general/${ID}`, both)).toMatchObject({ id: ID });
    expect(internalRoute("https://evil.test/chat/@acme/general", both)).toBeNull();
  });

  it("carries a search on any chat page (CHAT_PLAN.md S4)", () => {
    const s = (q: string, all = false, sort: "recent" | "relevant" = "recent") => ({ q, all, sort });
    expect(parseRoute("/chat/", "?search=deploy")).toEqual({ view: "home", search: s("deploy", true) });
    expect(parseRoute("/chat/@acme", "?search=deploy%20from%3Ame")).toEqual({ view: "workspace", ws: "acme", search: s("deploy from:me") });
    expect(parseRoute("/chat/@acme/general", "?search=x&scope=all&sort=relevant")).toEqual({ view: "room", ws: "acme", room: { channel: "general" }, search: s("x", true, "relevant") });
    expect(parseRoute(`/chat/@acme/general/${ID}`, `?reply=${ID2}&search=x`)).toEqual({ view: "room", ws: "acme", room: { channel: "general" }, id: ID, reply: ID2, search: s("x") });
    expect(parseRoute("/chat/@acme/general", "?search=%20%20")).toEqual({ view: "room", ws: "acme", room: { channel: "general" } });
    expect(routePath({ view: "room", ws: "acme", room: { channel: "general" }, search: s("deploy from:me", true, "relevant") })).toBe("/chat/@acme/general?search=deploy+from%3Ame&scope=all&sort=relevant");
    expect(routePath({ view: "home", search: s("x", true) })).toBe("/chat/?search=x");
    expect(routePath({ view: "room", ws: "acme", room: { channel: "general" }, id: ID, reply: ID2, search: s("x") })).toBe(`/chat/@acme/general/${ID}?reply=${ID2}&search=x`);
    for (const r of [{ view: "home", search: s("a b", true) }, { view: "room", ws: "acme", room: { dm: DM }, search: s("is:dm", true, "relevant") }] as const) {
      const u = new URL(routePath(r), "https://x.test");
      expect(parseRoute(u.pathname, u.search)).toEqual(r);
    }
    expect(withoutSearch({ view: "workspace", ws: "acme", search: s("x") })).toEqual({ view: "workspace", ws: "acme" });
  });
});

describe("search filters (CHAT_PLAN.md S4)", () => {
  const NOW = Date.UTC(2026, 11, 5, 12);
  it("shows a query's qualifiers as chips, dates as one", () => {
    expect(searchChips('deploy "in:#x" from:@Ana in:ops in:@acme/#dev with:me has:link is:dm on:2026-12-01 has:pdf has:gif mentions:me to:me', NOW)).toEqual([
      { key: "from:@ana", label: "from:@ana" }, { key: "in:#ops", label: "in:#ops" }, { key: "in:@acme/#dev", label: "in:@acme/#dev" },
      { key: "with:me", label: "with:me" }, { key: "has:link", label: "has:link" }, { key: "is:dm", label: "is:dm" }, { key: "date", label: "on:2026-12-01" },
      { key: "has:pdf", label: "has:pdf" }, { key: "mentions:me", label: "mentions:me" }, { key: "to:me", label: "to:me" },
    ]);
    expect(searchChips("after:2026-01-01 before:2026-02-01", NOW)).toEqual([{ key: "date", label: "after:2026-01-01 before:2026-02-01" }]);
    expect(searchChips("just words")).toEqual([]);
  });

  it("adds and removes filters by editing only their own words", () => {
    expect(removeChip("deploy from:@ana has:pdf -staging", "from:@ana")).toBe("deploy has:pdf -staging");
    expect(removeChip("x on:today before:2026-01-01", "date")).toBe("x");
    expect(addFilter("deploy", "in:#ops")).toBe("deploy in:#ops");
    expect(addFilter("deploy in:ops", "in:#ops")).toBe("deploy in:ops");
    expect(addFilter("deploy on:today", "on:yesterday")).toBe("deploy on:yesterday");
    expect(addFilter("deploy", "not a filter")).toBe("deploy");
  });

  it("offers filters from what the app knows", () => {
    const g = filterGroups({ all: true, workspaces: ["acme", "home"], channels: ["general"], members: ["me1", "ana"], self: "me1", now: NOW });
    expect(g.map((x) => x.label)).toEqual(["Workspace", "In channel", "From", "DMs with", "Mentions", "Has", "Kind", "Date"]);
    expect(g[0]!.options.map((o) => o.filter)).toEqual(["in:@acme", "in:@home"]);
    expect(g[2]!.options.map((o) => o.filter)).toEqual(["from:me", "from:@ana"]);
    expect(g[4]!.options.map((o) => o.filter)).toEqual(["mentions:me", "to:me", "mentions:@ana"]);
    expect(g[5]!.options.map((o) => o.filter)).toEqual(["has:link", "has:file", "has:image", "has:video", "has:audio", "has:pdf"]);
    expect(g[7]!.options.map((o) => o.filter)).toEqual(["on:today", "on:yesterday", "during:2026-12", "during:2026"]);
    expect(filterGroups({ all: false, workspaces: ["acme"], channels: [], members: [] }).map((x) => x.label)).toEqual(["From", "Mentions", "Has", "Kind", "Date"]);
    for (const x of g.flatMap((x) => x.options)) expect(searchChips(x.filter, NOW), x.filter).toHaveLength(1);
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
  const channel = (name: string, priv = false): ChatChannel => ({ name, topic: `@acme/c_${name}`, private: priv, public_read: false, encrypted: false, encryption_changed_at: null, encryption_changed_by: null, opt_ins: [], description: "", topic_line: "", guidelines: "", created_by: null, created_at: 0, archived: false, member: true, member_count: 1 });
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

  it("completes /command arguments from schemas and built-in definitions", () => {
    const cmds = {
      ...data,
      commands: [{
        name: "deploy", usage: "<staging|prod> [force] [note]", description: "Deploy the app",
        args: {
          type: "object" as const,
          properties: {
            env: { type: "string" as const, enum: ["staging", "prod"], description: "Target environment" },
            force: { type: "boolean" as const, description: "Skip checks" },
            note: { type: "string" as const, description: "Release note" },
          },
          required: ["env"],
        },
      }],
    };
    expect(completeReference("/deploy ", cmds)!.options.map((o) => o.apply)).toEqual(["staging ", "prod ", "env=", "force=", "note="]);
    expect(completeReference("/deploy st", cmds)).toMatchObject({ from: 8, options: [{ label: "staging", apply: "staging ", detail: "env · required", info: "Target environment" }] });
    expect(completeReference("/deploy env=", cmds)).toMatchObject({ from: 12, options: [{ label: "staging", apply: "staging " }, { label: "prod", apply: "prod " }] });
    expect(completeReference("/deploy env=p", cmds)).toMatchObject({ from: 12, options: [{ label: "prod", apply: "prod " }] });
    expect(completeReference("/deploy force=true ", cmds)!.options.map((o) => o.label)).toEqual(["staging", "prod", "env=", "note="]);
    // Once the sole matching argument is typed in full, close the list so Enter submits.
    expect(completeReference("/deploy prod", cmds)).toBeNull();
    expect(completeReference("/deploy prod", cmds, { explicit: true })!.options.map((o) => o.label)).toEqual(["prod"]);
    // Built-in commands complete channels, members, times and search qualifiers.
    expect(completeReference("/join ", cmds)!.options.map((o) => o.apply)).toEqual(["#general ", "#ops "]);
    expect(completeReference("/invite ", cmds)!.options.map((o) => o.apply)).toEqual(["@alice ", "@bob "]);
    expect(completeReference("/remind ", cmds)!.options.map((o) => o.apply)).toContain("in 20m ");
    expect(completeReference("/search has:i", cmds)!.options.map((o) => o.apply)).toEqual(["has:image "]);
    // Only line 0 is a command; line 2 mentions still work.
    expect(completeReference("hello\n/de", cmds)).toBeNull();
    expect(completeReference("hello\nhi @al", cmds)).toMatchObject({ from: 9, options: [{ label: "@alice" }] });
  });

  it("turns pasted permalinks into references", () => {
    const o = "https://subetha.us";
    expect(permalinkReference(`${o}/chat/@acme/general`, "acme", [o])).toBe("#general");
    expect(permalinkReference(`${o}/chat/@acme/general/${ID}`, "acme", [o])).toBe(`#general/${ID}`);
    expect(permalinkReference(`${o}/chat/@acme/general/${ID}?reply=${ID2}`, "acme", [o])).toBe(`#general/${ID2}`);
    expect(permalinkReference(`${o}/chat/@other/general/${ID}`, "acme", [o])).toBe(`#@other/general/${ID}`);
    expect(permalinkReference(`https://elsewhere.test/chat/@acme/general`, "acme", [o])).toBeNull();
    expect(permalinkReference(`see ${o}/chat/@acme/general`, "acme", [o])).toBeNull();
    expect(permalinkReference(`${o}/chat/@acme/general`, "acme", ["https://chat.x.test", o])).toBe("#general");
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

  it("applies Fitzpatrick skin tones, resolves _toneN shortcodes, and builds Twemoji image URLs (^chat-app-emoji)", () => {
    expect(supportsSkinTone("👍")).toBe(true);
    expect(supportsSkinTone("🚀")).toBe(false);
    expect(applySkinTone("👍", 3)).toBe("👍🏽");
    expect(applySkinTone("👍🏽", 0)).toBe("👍");
    expect(applySkinTone("🚀", 4)).toBe("🚀");
    expect(emojiView(":+1_tone3:")).toEqual({ kind: "text", text: "👍🏽", name: "+1_tone3" });
    expect(unknownShortcode("+1_tone3", new Map())).toBe(false);
    expect(withSkinTone({ name: "+1", emoji: "👍" }, 2)).toEqual({ name: "+1_tone2", emoji: "👍🏼" });
    expect(withSkinTone({ name: "rocket", emoji: "🚀" }, 2)).toEqual({ name: "rocket", emoji: "🚀" });

    expect(emojiCodepoints("👍")).toBe("1f44d");
    expect(emojiCodepoints("👍🏽")).toBe("1f44d-1f3fd");
    expect(emojiCodepoints("❤️")).toBe("2764");
    expect(emojiImageUrl("👍🏽", "https://cdn.example/svg")).toBe("https://cdn.example/svg/1f44d-1f3fd.svg");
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
    expect(firstLink("see https://example.com/a and https://b.test", [o])).toBe("https://example.com/a");
    expect(firstLink("[docs](https://docs.example.com) ok", [o])).toBe("https://docs.example.com");
    expect(firstLink("internal https://x.test/chat/@acme/general only", [o])).toBeNull();
    expect(firstLink("> quoted https://q.example.com", [o])).toBe("https://q.example.com");
    expect(firstLink("`https://code.example.com`", [o])).toBeNull();
  });

  it("propagates E2EE metadata through prepareAttachment (^chat-e2ee)", async () => {
    const file = new File([new Uint8Array([1, 2, 3])], "secret.pdf", { type: "application/pdf" });
    const enc = { alg: "aes-256-gcm" as const, key: "k", iv: "i", sha256: "0".repeat(64), name: "secret.pdf", type: "application/pdf", size: 3 };
    const att = await prepareAttachment(file, async () => ({
      name: "secret.pdf",
      url: "https://x.test/file/f1/encrypted.bin",
      type: "application/pdf",
      size: 3,
      enc,
    }));
    expect(att.enc).toEqual(enc);
    expect(att.url).toBe("https://x.test/file/f1/encrypted.bin");
  });
});

describe("virtualized message list, new-messages line, jump-to-date (^chat-app-list)", () => {
  it("renders all rows under threshold and slices with spacers above threshold", () => {
    expect(computeVirtualWindow(40, 200, 600, new Map())).toEqual({ start: 0, end: 40, topPad: 0, bottomPad: 0 });
    const heights = new Map<number, number>([[0, 100], [1, 100]]);
    const win = computeVirtualWindow(200, 3200, 640, heights, { defaultHeight: 64, overscan: 5, threshold: 80 });
    expect(win.start).toBeGreaterThan(30);
    expect(win.end).toBeLessThan(80);
    expect(win.topPad).toBeGreaterThan(0);
    expect(win.bottomPad).toBeGreaterThan(0);

    // Pinning an index ensures permalink/jump targets are always mounted.
    const pinned = computeVirtualWindow(200, 0, 640, new Map(), { defaultHeight: 64, overscan: 2, threshold: 80, pinIndex: 150 });
    expect(pinned.end).toBe(151);
  });

  it("locates the new-messages divider index", () => {
    const list = [msg("01JD5Z00000000000000000001"), msg("01JD5Z00000000000000000002"), msg("01JD5Z00000000000000000003")];
    expect(findNewMessagesIndex(list, null)).toBe(-1);
    expect(findNewMessagesIndex(list, "01JD5Z00000000000000000001")).toBe(1);
    expect(findNewMessagesIndex(list, "01JD5Z00000000000000000003")).toBe(-1);
  });

  it("builds valid ULID floors and finds the first message on or after a local date", () => {
    expect(parseLocalDateMs("2026-02-30")).toBeNull();
    expect(ulidFloorForDate("bad")).toBeNull();
    const u1 = ulidFloorForTime(1_700_000_000_000);
    const u2 = ulidFloorForTime(1_700_000_001_000);
    expect(u1).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(u1.endsWith("0000000000000000")).toBe(true);
    expect(u2 > u1).toBe(true);

    const day1 = Math.floor(parseLocalDateMs("2026-12-01")! / 1000);
    const day2 = Math.floor(parseLocalDateMs("2026-12-02")! / 1000);
    const list = [msg(ID, { time: day1 + 60 }), msg(ID2, { time: day2 + 60 })];
    expect(firstMessageOnOrAfter(list, "2026-12-02")?.id).toBe(ID2);
    expect(firstMessageOnOrAfter(list, "2026-12-03")).toBeNull();
  });
});

describe("formatting toolbar (^chat-app-compose)", () => {
  it("wraps selections and positions cursor cleanly for all formatting actions", () => {
    expect(applyFormat("hello world", 6, 11, "bold")).toEqual({ insert: "**world**", selectFrom: 8, selectTo: 13 });
    expect(applyFormat("hello", 0, 5, "italic")).toEqual({ insert: "_hello_", selectFrom: 1, selectTo: 6 });
    expect(applyFormat("old", 0, 3, "strike")).toEqual({ insert: "~~old~~", selectFrom: 2, selectTo: 5 });
    expect(applyFormat("fn()", 0, 4, "code")).toEqual({ insert: "`fn()`", selectFrom: 1, selectTo: 5 });
    expect(applyFormat("x = 1", 0, 5, "codeblock")).toEqual({ insert: "```\nx = 1\n```", selectFrom: 4, selectTo: 9 });
    expect(applyFormat("a\nb", 0, 3, "quote")).toEqual({ insert: "> a\n> b", selectFrom: 2, selectTo: 7 });
    expect(applyFormat("one\ntwo", 0, 7, "list")).toEqual({ insert: "- one\n- two", selectFrom: 2, selectTo: 11 });
    expect(applyFormat("docs", 0, 4, "link")).toEqual({ insert: "[docs](https://)", selectFrom: 7, selectTo: 15 });
    expect(applyFormat("", 0, 0, "link")).toEqual({ insert: "[text](https://)", selectFrom: 1, selectTo: 5 });
  });
});

describe("offline outbox (^chat-app-offline-push)", () => {
  it("queues, filters by room/thread, persists, and removes items", () => {
    const store = new Map<string, string>();
    const mem = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    let q = addOutboxItem([], { id: "o1", ws: "acme", room: { channel: "general" }, text: "hello offline", createdAt: 1 });
    q = addOutboxItem(q, { id: "o2", ws: "acme", room: { channel: "general" }, thread: ID, text: "thread reply", createdAt: 2 });
    q = addOutboxItem(q, { id: "o3", ws: "acme", room: { channel: "random" }, text: "other room", createdAt: 3 });
    saveOutbox(q, mem);
    const loaded = loadOutbox(mem);
    expect(loaded.map((x) => x.id)).toEqual(["o1", "o2", "o3"]);
    expect(outboxForRoom(loaded, "acme", { channel: "general" }).map((x) => x.id)).toEqual(["o1"]);
    expect(outboxForRoom(loaded, "acme", { channel: "general" }, ID).map((x) => x.id)).toEqual(["o2"]);
    expect(removeOutboxItem(loaded, "o1").map((x) => x.id)).toEqual(["o2", "o3"]);
  });

  it("distinguishes network/offline failures from HTTP API errors", () => {
    expect(isNetworkError(new Error("anything"), false)).toBe(true);
    expect(isNetworkError(new TypeError("Failed to fetch"), true)).toBe(true);
    expect(isNetworkError(Object.assign(new Error("forbidden"), { status: 403 }), true)).toBe(false);
    expect(isNetworkError(new Error("invalid message"), true)).toBe(false);
  });
});

describe("string catalog (^chat-app-i18n)", () => {
  it("resolves keys, interpolates placeholders, and falls back from region to language to en", () => {
    expect(t("app.name", undefined, "en")).toBe(EN["app.name"]);
    expect(t("room.messagePlaceholder", { title: "#general" }, "en")).toBe("Message #general");

    registerLocale("es", { "app.signOut": "Cerrar sesión", "room.messagePlaceholder": "Mensaje a {title}" });
    registerLocale("es-MX", { "app.signOut": "Salir" });
    expect(availableLocales()).toEqual(expect.arrayContaining(["en", "es", "es-mx"]));
    expect(t("app.signOut", undefined, "es-MX")).toBe("Salir");
    expect(t("room.messagePlaceholder", { title: "#ops" }, "es-MX")).toBe("Mensaje a #ops");
    expect(t("nav.later", undefined, "es-MX")).toBe("Later");

    setLocale("es");
    expect(t("app.signOut")).toBe("Cerrar sesión");
    setLocale("en");
  });
});

describe("signed posts (^chat-app-auth)", () => {
  it("loads browser device keys and signs chat envelopes verifiable with verifyEnvelope", async () => {
    const dev = await generateDeviceKey();
    const map = new Map<string, string>([[BROWSER_SEED_KEY, base64urlEncode(dev.seed!)]]);
    const loaded = await loadBrowserDeviceKey({ getItem: (k) => map.get(k) ?? null });
    expect(loaded?.deviceId).toBe(dev.deviceId);

    const env = await buildSignedChatEnvelope({
      ws: "acme",
      room: { channel: "general" },
      text: "hello @bob",
      device: loaded!,
    });
    expect(env.topic).toBe("@acme/c_general");
    expect(env.chat).toEqual({ v: 1, kind: "post", mentions: ["bob"] });
    expect(env.sender).toBe(dev.deviceId);
    expect(typeof env.sig).toBe("string");
    expect(await verifyEnvelope(env)).toBe(true);
  });
});

describe("bookmarks and channel files gallery (^chat-app-bookmarks-files)", () => {
  it("validates safe bookmark URLs", () => {
    expect(safeBookmarkUrl("https://subetha.us/docs")).toBe("https://subetha.us/docs");
    expect(safeBookmarkUrl("/chat/@acme/ops")).toBe("/chat/@acme/ops");
    expect(safeBookmarkUrl("javascript:alert(1)")).toBeNull();
    expect(safeBookmarkUrl("data:text/html,hi")).toBeNull();
  });

  it("collects and filters non-deleted attachments newest-first", () => {
    const list = [
      msg(ID, { from: { account: "a", handle: "alice", kind: "human" }, attachments: [{ name: "a.png", url: "https://x.test/file/1/a.png", type: "image/png" }] }),
      msg(ID2, { deleted_at: 99, attachments: [{ name: "gone.pdf", url: "https://x.test/file/2/gone.pdf", type: "application/pdf" }] }),
      msg("01JD5Z0000000000000000000C", { from: { account: "b", handle: "bob", kind: "human" }, attachments: [{ name: "spec.pdf", url: "https://x.test/file/3/spec.pdf", type: "application/pdf" }] }),
    ];
    const files = collectRoomFiles(list);
    expect(files.map((f) => f.attachment.name)).toEqual(["spec.pdf", "a.png"]);
    expect(filterRoomFiles(files, "image").map((f) => f.attachment.name)).toEqual(["a.png"]);
    expect(filterRoomFiles(files, "file").map((f) => f.attachment.name)).toEqual(["spec.pdf"]);
  });
});
