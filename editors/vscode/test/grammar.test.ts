// The SubEtha Markdown TextMate grammar, tokenized with VS Code's own engine (vscode-textmate and
// oniguruma), and the extension manifest that points at it.
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import * as oniguruma from "vscode-oniguruma";
import * as vsctm from "vscode-textmate";

const ROOT = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
let grammar: vsctm.IGrammar;

beforeAll(async () => {
  const wasm = readFileSync(join(require.resolve("vscode-oniguruma"), "..", "onig.wasm"));
  await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new vsctm.Registry({
    onigLib: Promise.resolve({ createOnigScanner: (p: string[]) => new oniguruma.OnigScanner(p), createOnigString: (s: string) => new oniguruma.OnigString(s) }),
    loadGrammar: async () => vsctm.parseRawGrammar(readFileSync(join(ROOT, "syntaxes/subetha-markdown.tmLanguage.json"), "utf8"), "grammar.json"),
  });
  grammar = (await registry.loadGrammar("text.subetha-markdown"))!;
});

/** Each token's text and its innermost scope (without the language suffix), skipping plain text. */
function tokens(text: string): [string, string][] {
  let state = vsctm.INITIAL;
  const out: [string, string][] = [];
  for (const line of text.split("\n")) {
    const r = grammar.tokenizeLine(line, state);
    for (const t of r.tokens) {
      const scope = t.scopes.at(-1)!;
      if (scope === "text.subetha-markdown") continue;
      out.push([line.slice(t.startIndex, t.endIndex), scope.replace(/\.subetha-markdown$/, "")]);
    }
    state = r.ruleStack;
  }
  return out;
}
const scopeOf = (text: string, piece: string) => tokens(text).filter(([s]) => s === piece).map(([, sc]) => sc);

describe("SubEtha Markdown grammar", () => {
  it("marks mentions, channels, message references and emoji as the parser finds them", () => {
    const t = tokens("Hi @alice, @here: see #general, #@acme/ops/01JD5A2Z3K8Q9V6X7W4T1R0S2N and :tada:");
    expect(t).toEqual([
      ["@alice", "variable.other.mention"], ["@here", "keyword.other.mention.broadcast"], ["#general", "entity.name.type.channel"],
      ["#@acme/ops/01JD5A2Z3K8Q9V6X7W4T1R0S2N", "entity.name.tag.message-ref"], [":tada:", "constant.other.emoji"],
    ]);
    // Boundaries (spec/vectors/chat/markdown.json): none of these are references.
    expect(tokens("bob@example.com a#b #123 &#39; path/#x #ops_ @alice_x 10:30:45 :30: a:tada:")).toEqual([]);
    expect(scopeOf("#ops- @alice-", "#ops")).toEqual(["entity.name.type.channel"]);
    expect(scopeOf("#ops- @alice-", "@alice")).toEqual(["variable.other.mention"]);
  });

  it("marks formatting, code, links and escapes", () => {
    expect(scopeOf("**bold** and *em* and _em_ and ~~gone~~", "bold")).toEqual(["markup.bold"]);
    expect(scopeOf("**bold** and *em* and _em_ and ~~gone~~", "em")).toEqual(["markup.italic", "markup.italic"]);
    expect(scopeOf("**bold** and *em* and _em_ and ~~gone~~", "gone")).toEqual(["markup.strikethrough"]);
    expect(tokens("2*3*4 and snake_case_name")).toEqual([]);
    expect(scopeOf("use `@alice #general` here", "@alice #general")).toEqual(["markup.inline.raw"]);
    expect(scopeOf("\\@alice", "\\@")).toEqual(["constant.character.escape"]);
    expect(tokens("[the docs](https://subetha.us/docs/)")).toEqual([
      ["[", "punctuation.definition.link.title.begin"], ["the docs", "string.other.link.title"], ["]", "punctuation.definition.link.title.end"],
      ["(", "punctuation.definition.metadata"], ["https://subetha.us/docs/", "markup.underline.link"], [")", "punctuation.definition.metadata"],
    ]);
    expect(scopeOf("see https://e.com/a?b=1.", "https://e.com/a?b=1")).toEqual(["markup.underline.link"]);
  });

  it("marks blocks and a leading command", () => {
    const t = tokens("/deploy prod\n> quoted @bob\n- item\n```js\nconst x = \"@nobody\";\n```\n/not-a-command");
    expect(t.slice(0, 2)).toEqual([["/", "punctuation.definition.command"], ["deploy", "keyword.control.command"]]);
    expect(t).toContainEqual(["@bob", "variable.other.mention"]);
    expect(t).toContainEqual(["-", "punctuation.definition.list.begin"]);
    expect(t).toContainEqual(["const x = \"@nobody\";", "markup.raw.block"]);
    expect(t).toContainEqual(["js", "fenced_code.block.language"]);
    expect(t.some(([s]) => s === "not-a-command")).toBe(false);
  });
});

describe("extension manifest", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  it("contributes the language, its grammar and settings", () => {
    expect(pkg.contributes.languages[0]).toMatchObject({ id: "subetha-markdown", filenamePatterns: ["*.subetha.md"] });
    for (const g of pkg.contributes.grammars) expect(existsSync(join(ROOT, g.path))).toBe(true);
    expect(existsSync(join(ROOT, pkg.contributes.languages[0].configuration))).toBe(true);
    expect(Object.keys(pkg.contributes.configuration.properties)).toEqual(["subethaChat.url", "subethaChat.workspace"]);
    expect(pkg.main).toBe("./dist/extension.cjs");
  });
});
