// Checks the TypeScript chat profile (sdk/js/src/chat) against spec/vectors/chat, and the
// mechanism registry (spec/chat-mechanisms.json) against its own rules.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as chat from "@subetha/sdk/chat";
import { validateEnvelope, type Envelope } from "@subetha/sdk/protocol";

const load = (n: string) => JSON.parse(readFileSync(new URL(`../vectors/chat/${n}`, import.meta.url), "utf8"));

it("every chat vector file is covered", () => {
  expect(readdirSync(new URL("../vectors/chat/", import.meta.url)).sort()).toEqual(["events.json", "markdown.json", "mechanisms.json", "names.json"]);
});

describe("chat names", () => {
  const v = load("names.json");
  it("channel, member and command topics", () => {
    for (const c of v.channel) expect(chat.channelTopic(c.workspace, c.channel)).toBe(c.topic);
    for (const c of v.member) expect(chat.memberTopic(c.workspace, c.handle, c.suffix)).toBe(c.topic);
    for (const c of v.command) expect(chat.commandTopic(c.workspace, c.command)).toBe(c.topic);
    for (const n of v.invalid_channel_names) expect(() => chat.channelTopic("acme", n), n).toThrow();
  });
  it("dm topics", async () => {
    for (const c of v.dm) expect(await chat.dmTopic(c.workspace, c.accounts, { encrypted: !!c.encrypted })).toBe(c.topic);
  });
  it("parse", () => {
    for (const c of v.parse) expect(chat.parseChatTopic(c.topic), c.topic).toEqual(c.chat);
  });
  it("permalinks", () => {
    for (const c of v.permalinks) expect(chat.parsePermalink(c.url), c.url).toEqual(c.parsed);
    for (const c of v.build) {
      expect(chat.permalink(c.base, c.link)).toBe(c.url);
      expect(chat.parsePermalink(c.url)).toEqual(chat.parsePermalink(c.url.replace(/[0-9A-Z]{26}/g, (s: string) => s.toLowerCase())));
    }
  });
});

describe("SubEtha Markdown", () => {
  const v = load("markdown.json");
  for (const c of v.cases) it(c.name, () => {
    const ast = chat.parse(c.input);
    expect(ast).toEqual(c.ast);
    expect(chat.extractRefs(ast)).toEqual(c.refs);
    expect(chat.toPlainText(ast)).toBe(c.plain);
  });
});

describe("chat events", () => {
  const v = load("events.json");
  for (const c of v.cases) it(c.name, () => {
    expect(validateEnvelope(c.envelope)).toEqual([]);
    expect(chat.validateChatEvent(c.envelope as Envelope, { relay: c.relay })).toEqual(c.problems);
  });
  it("fills mentions", () => {
    for (const f of v.fill) expect(chat.withMentions(f.input)).toEqual(f.output);
  });
});

describe("chat mechanisms", () => {
  const v = load("mechanisms.json");
  it("registry is valid", () => expect(chat.validateRegistry(v.registry)).toEqual([]));
  for (const s of v.scenarios) it(s.name, () => {
    const eff = chat.evaluateAll(v.registry, s.policies);
    expect(eff).toEqual(s.effective);
    for (const a of s.applies) for (const [id, want] of Object.entries(a.result)) expect(chat.appliesTo(eff[id]!, a.consented, a.all), `${a.name}: ${id}`).toBe(want);
  });
  it("layer checks", () => {
    for (const c of v.layer_checks) expect(chat.validateLayer(v.registry, c.layer, c.policy)).toEqual(c.problems);
  });
});

describe("spec/chat-mechanisms.json", () => {
  const reg = JSON.parse(readFileSync(new URL("../chat-mechanisms.json", import.meta.url), "utf8")) as chat.Registry;
  it("is a valid registry", () => {
    expect(reg.version).toBe(1);
    expect(chat.validateRegistry(reg)).toEqual([]);
    expect(reg.mechanisms.length).toBeGreaterThanOrEqual(20);
  });
  it("names every mechanism the spec and plan rely on", () => {
    const ids = reg.mechanisms.map((m) => m.id);
    for (const id of ["mention_here", "mention_channel", "paid_escalation", "external_images", "link_unfurl", "autoplay_media", "custom_emoji_upload", "user_commands", "webhook_commands", "mcp_commands", "bots_post", "agents_post", "anonymous_post", "ai_transforms", "guests"]) expect(ids).toContain(id);
  });
  it("things that cost the owner money or leave the workspace are off by default", () => {
    const def = Object.fromEntries(reg.mechanisms.map((m) => [m.id, m.default]));
    for (const id of ["paid_escalation", "anonymous_post", "ai_transforms", "webhook_commands", "mcp_commands", "guests", "external_shared_channel"]) expect(def[id], id).toBe("deny");
  });
});
