// Phase 7 helpers: Slack payloads → SubEtha Markdown, Markdown → HTML for feeds, and draft
// tokens/completion for the lookup API and the language server.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  activeCommandArg, chatTokens, completeCommandArgs, completionAt, escapeMarkdown, extractRefs,
  markdownToHtml, parse, slackToMarkdown, toPlainText, type CommandArgsSchema,
} from "../src/chat/index.ts";

const vectors = JSON.parse(readFileSync(new URL("../../../spec/vectors/chat/markdown.json", import.meta.url), "utf8")) as { cases: { name: string; input: string; refs: { mentions: string[]; channels: string[]; messages: string[]; emoji: string[] } }[] };
const md = (p: Parameters<typeof slackToMarkdown>[0]) => slackToMarkdown(p)?.message;

describe("Slack payloads", () => {
  it("converts mrkdwn: bold, strike, links, mentions, channels, entities", () => {
    expect(md({ text: "Hello *world* and _you_ ~gone~ <https://example.com|Example &amp; co> <!here> <@U123|alice> <@U0ABC> <#C1|general> 5 &lt; 6 `*code*`" }))
      .toBe("Hello **world** and _you_ ~~gone~~ [Example & co](https://example.com) @here @alice \\@U0ABC #general 5 < 6 `*code*`");
    expect(md({ text: "see <https://x.test/a?b=1&amp;c=2>" })).toBe("see https://x.test/a?b=1&c=2");
    expect(md({ text: "<javascript:alert(1)|click>" })).toBe("click");
    expect(md({ text: "<!date^1392734382^{date}|Feb 18> <!subteam^S1|@ops>" })).toBe("Feb 18 \\@ops");
    expect(md({ text: "2*3*4 stays" })).toBe("2*3*4 stays");
  });

  it("keeps code as code", () => {
    expect(md({ text: "```\nline1\n*x*\n```" })).toBe("```\nline1\n*x*\n```");
    expect(md({ text: "a ```inline``` b" })).toBe("a `inline` b");
  });

  it("treats mrkdwn: false as plain text", () => {
    const m = md({ text: "plain *not bold* @bob #c :tada:\n- item", mrkdwn: false })!;
    expect(toPlainText(parse(m))).toBe("plain *not bold* @bob #c :tada:\n- item");
    expect(extractRefs(parse(m))).toEqual({ mentions: [], channels: [], messages: [], emoji: [] });
  });

  it("escapes plain text so it renders as written", () => {
    for (const s of ["- item\n> q\n1. x\n+ y", "@bob #c :tada: a*b _c_ ~~d~~ `e` [f](g) \\h", "Time: 5pm #42 a@b.c"]) {
      expect(toPlainText(parse(escapeMarkdown(s)))).toBe(s);
    }
  });

  it("renders blocks in place of text", () => {
    expect(md({
      text: "fallback",
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Deploy: done" } },
        { type: "section", text: { type: "mrkdwn", text: "*Status* ok" }, fields: [{ type: "mrkdwn", text: "*Env*\nprod" }] },
        { type: "divider" },
        { type: "context", elements: [{ type: "mrkdwn", text: "by ci" }] },
        { type: "actions", elements: [{ type: "button" }] },
      ],
    })).toBe("**Deploy: done**\n\n**Status** ok\n**Env**\nprod\n\n---\n\n_by ci_");
    expect(md({ blocks: [{ type: "rich_text", elements: [
      { type: "rich_text_section", elements: [{ type: "text", text: "hi " }, { type: "text", text: "bold", style: { bold: true } }, { type: "text", text: " " }, { type: "emoji", name: "tada" }, { type: "text", text: " " }, { type: "link", url: "https://e.test", text: "e" }] },
      { type: "rich_text_list", style: "ordered", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "one" }] }] },
      { type: "rich_text_preformatted", elements: [{ type: "text", text: "x = 1" }] },
    ] }] })).toBe("hi **bold** :tada: [e](https://e.test)\n\n1. one\n\n```\nx = 1\n```");
  });

  it("renders legacy attachments", () => {
    expect(md({ text: "Build finished", attachments: [{ pretext: "pre", title: "Build #42", title_link: "https://ci.test/42", text: "*ok*", fields: [{ title: "Time", value: "3m" }], footer: "CI", color: "good" }] }))
      .toBe("Build finished\n\npre\n\n**[Build #42](https://ci.test/42)**\n**ok**\n**Time**: 3m\n_CI_");
    expect(md({ attachments: [{ fallback: "only fallback" }] })).toBe("only fallback");
  });

  it("returns null when there's nothing to show", () => {
    expect(slackToMarkdown({})).toBeNull();
    expect(slackToMarkdown({ text: "  ", blocks: [] })).toBeNull();
    expect(slackToMarkdown({ blocks: [{ type: "actions" }] })).toBeNull();
  });
});

describe("Markdown → HTML", () => {
  const o = { base: "https://subetha.us/", workspace: "acme", emoji: { party: "https://cdn.test/p.png" } };
  it("escapes everything and links references", () => {
    expect(markdownToHtml("**hi** <b>x</b> & @bob #general :tada: :party: :nope:", o))
      .toBe('<p><strong>hi</strong> &lt;b&gt;x&lt;/b&gt; &amp; <b>@bob</b> <a href="https://subetha.us/chat/@acme/general">#general</a> 🎉 <img src="https://cdn.test/p.png" alt=":party:" width="20" height="20"> :nope:</p>');
    expect(markdownToHtml("> quote\n\n- a\n- b\n\n3. c\n\n```js\n<x>\n```", o)).toBe('<blockquote><p>quote</p></blockquote><ul><li>a</li><li>b</li></ul><ol start="3"><li>c</li></ol><pre><code class="language-js">&lt;x&gt;</code></pre>');
    expect(markdownToHtml("[t](https://e.test/?a=1&b=\"2\") #@other/ops/01JAAAAAAAAAAAAAAAAAAAAAAA", o))
      .toBe('<p><a href="https://e.test/?a=1&amp;b=&quot;2&quot;">t</a> <a href="https://subetha.us/chat/@other/ops/01JAAAAAAAAAAAAAAAAAAAAAAA">#@other/ops › message</a></p>');
  });
});

describe("draft tokens and completion", () => {
  it("finds the same references as the parser, on every Markdown vector", () => {
    for (const c of vectors.cases) {
      const toks = chatTokens(c.input);
      const sorted = (xs: string[]) => [...new Set(xs)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const got = {
        mentions: sorted(toks.filter((t) => t.kind === "mention").map((t) => t.handle!)),
        channels: sorted(toks.filter((t) => t.kind !== "mention" && t.kind !== "emoji").map((t) => (t.workspace ? `@${t.workspace}/${t.channel}` : t.channel!))),
        emoji: sorted(toks.filter((t) => t.kind === "emoji").map((t) => t.emoji!)),
      };
      expect(got, c.name).toEqual({ mentions: c.refs.mentions, channels: c.refs.channels, emoji: c.refs.emoji });
    }
  });

  it("gives offsets", () => {
    const text = "hi @Alice, see #general and :tada: `@not` \\#esc";
    expect(chatTokens(text).map((t) => [t.kind, text.slice(t.start, t.end)])).toEqual([["mention", "@Alice"], ["channel", "#general"], ["emoji", ":tada:"]]);
    expect(chatTokens("```\n@a\n```\n@b").map((t) => t.text)).toEqual(["@b"]);
  });

  it("knows what is being typed", () => {
    expect(completionAt("hi @al", 6)).toEqual({ kind: "mention", query: "al", start: 3, end: 6 });
    expect(completionAt("hi @alxyz rest", 6)).toEqual({ kind: "mention", query: "al", start: 3, end: 9 });
    expect(completionAt("#gen", 4)).toEqual({ kind: "channel", query: "gen", start: 0, end: 4 });
    expect(completionAt("x #", 3)).toEqual({ kind: "channel", query: "", start: 2, end: 3 });
    expect(completionAt("x #@acme/op", 11)).toEqual({ kind: "channel", query: "op", workspace: "acme", start: 2, end: 11 });
    expect(completionAt("x #@acm", 7)).toBeNull();
    expect(completionAt("a :tad:", 6)).toEqual({ kind: "emoji", query: "tad", start: 2, end: 7 });
    expect(completionAt("/dep", 4)).toEqual({ kind: "command", query: "dep", start: 0, end: 4 });
    expect(completionAt("a@b", 3)).toBeNull();
    expect(completionAt("`@a", 3)).toEqual({ kind: "mention", query: "a", start: 1, end: 3 });
    expect(completionAt("`x` `@a`", 7)).toBeNull();
    expect(completionAt("plain", 5)).toBeNull();
    // Command arguments on line 0; explicit sigils still win, and line 1+ is not a command.
    expect(completionAt("/deploy ", 8)).toEqual({ kind: "command_arg", command: "deploy", query: "", argIndex: 0, args: [], start: 8, end: 8 });
    expect(completionAt("/deploy st", 10)).toEqual({ kind: "command_arg", command: "deploy", query: "st", argIndex: 0, args: [], start: 8, end: 10 });
    expect(completionAt("/deploy env=st", 14)).toEqual({ kind: "command_arg", command: "deploy", arg: "env", query: "st", argIndex: 0, args: [], start: 12, end: 14 });
    expect(completionAt("/deploy env=st force=true", 14)).toMatchObject({ kind: "command_arg", command: "deploy", arg: "env", query: "st", start: 12, end: 14, args: [{ key: "force", value: "true" }] });
    expect(completionAt("/deploy env=staging", 10)).toMatchObject({ kind: "command_arg", command: "deploy", query: "en", start: 8, end: 12 });
    expect(completionAt("/deploy \"quoted ", 16)).toBeNull();
    expect(completionAt("/join #gen", 10)).toEqual({ kind: "channel", query: "gen", start: 6, end: 10 });
    expect(completionAt("/me hi @al", 10)).toEqual({ kind: "mention", query: "al", start: 7, end: 10 });
    expect(completionAt("/deploy\nnext line ", 18)).toBeNull();
  });

  it("completes registered and built-in /command arguments", () => {
    const schema: CommandArgsSchema = {
      type: "object",
      properties: {
        env: { type: "string", enum: ["staging", "prod"], description: "Target environment" },
        force: { type: "boolean", description: "Skip checks" },
        note: { type: "string", description: "Release note" },
      },
      required: ["env"],
    };
    const source = {
      commands: [{ name: "deploy", usage: "<staging|prod> [force] [note]", description: "Deploy", args: schema }],
      channels: [
        { name: "general", private: false, archived: false, member_count: 5, description: "Main" },
        { name: "ops", private: true, archived: false, member_count: 2 },
        { name: "old", private: false, archived: true, member_count: 1 },
      ],
      members: [
        { handle: "alice", name: "Alice", kind: "human", role: "owner" },
        { handle: "bob", name: "Bob", kind: "human", role: "member" },
      ],
    };
    const items = (text: string, offset = text.length) => completeCommandArgs(completionAt(text, offset)!, source);

    expect(items("/deploy ").map((i) => i.insert)).toEqual(["staging", "prod", "env=", "force=", "note="]);
    expect(items("/deploy st").map((i) => i.insert)).toEqual(["staging"]);
    expect(items("/deploy f").map((i) => i.insert)).toEqual(["force="]);
    expect(items("/deploy env=").map((i) => i.insert)).toEqual(["staging", "prod"]);
    expect(items("/deploy env=p").map((i) => i.insert)).toEqual(["prod"]);
    expect(items("/deploy staging ").map((i) => i.insert)).toEqual(["true", "false", "force=", "note="]);
    expect(items("/deploy force=true ").map((i) => i.insert)).toEqual(["staging", "prod", "env=", "note="]);
    expect(items("/deploy staging true ").map((i) => i.insert)).toEqual(["note="]);
    expect(items("/deploy staging true releasing ")).toEqual([]);
    expect(items("/deploy bogus=")).toEqual([]);
    expect(activeCommandArg(completionAt("/deploy force=true ", 19)!, schema).active).toBe("env");

    // Built-in commands: channels, members, /remind times, /search qualifiers.
    expect(items("/join ").map((i) => i.insert)).toEqual(["#general", "#ops"]);
    expect(items("/join op").map((i) => i.insert)).toEqual(["#ops"]);
    expect(items("/join #general ")).toEqual([]);
    expect(items("/invite ").map((i) => i.insert)).toEqual(["@alice", "@bob"]);
    expect(items("/dm al").map((i) => i.insert)).toEqual(["@alice"]);
    expect(items("/dm @alice hi ")).toEqual([]);
    expect(items("/remind ").map((i) => i.insert)).toEqual(["in 20m ", "in 1h ", "in 2h ", "in 1d ", "in 1w ", "at "]);
    expect(items("/remind in 2").map((i) => i.insert)).toEqual(["20m ", "2h "]);
    expect(items("/remind 2").map((i) => i.insert)).toEqual(["20m ", "2h "]);
    expect(items("/remind in 20m hi ")).toEqual([]);
    expect(items("/search has:i").map((i) => i.insert)).toEqual(["has:image"]);
    expect(items("/search in:").map((i) => i.insert)).toEqual(["in:#general", "in:#ops"]);
    expect(items("/search from:").map((i) => i.insert)).toEqual(["from:me", "from:@alice", "from:@bob"]);
    expect(items("/search plain ")).toEqual([]);
  });
});
