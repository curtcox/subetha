// Shared by the docs builder (build.mjs) and the docs manifest and search index (docs-index.mjs):
// the sidebar's page list, Markdown expansion and the Markdown renderer, so both see the same pages
// with the same heading ids.
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const docsDir = join(repo, "docs");

// ---------------------------------------------------------------- navigation
/** Order of the sidebar. Every docs/*.md must be listed (the build fails otherwise).
 *  @type {readonly [string, string][]} */
export const NAV = [
  ["index", "Overview"],
  ["getting-started", "Getting started"],
  ["concepts", "Concepts"],
  ["publishing", "Publishing"],
  ["subscribing", "Subscribing"],
  ["transports", "Transports"],
  ["transforms", "Model transforms & asking a topic"],
  ["cronly-webhooks", "Cronly job triggers"],
  ["edge", "Edge transports"],
  ["pricing", "Pricing & billing"],
  ["books", "Books & reserves"],
  ["review-log", "Review log (draft)"],
  ["tokens", "Tokens & policies"],
  ["devices", "Devices"],
  ["static-web-apps", "Static web apps"],
  ["alerts", "Alerts & acknowledgements"],
  ["problem-reports", "Problem reports"],
  ["chat", "SubEtha Chat"],
  ["chat-operations", "Running SubEtha Chat"],
  ["multi-agent-workspaces", "Humans and agents together"],
  ["chat-privacy", "Channel privacy and encryption"],
  ["chat-bridge", "Encrypted rooms from AI clients"],
  ["guarded-voice", "Guarded-line voice bridge"],
  ["sdks", "SDKs & CLI"],
  ["agents", "Agents (MCP, llms.txt)"],
  ["self-hosting", "Self-hosting & gateways"],
  ["p2pmfa-dependencies", "P2PMFA dependencies"],
  ["api", "API reference"],
];
/** @type {readonly [string, string][]} */
export const LEGAL = [
  ["legal/terms", "Terms of Service"],
  ["legal/privacy", "Privacy Policy"],
  ["legal/aup", "Acceptable Use Policy"],
  ["legal/guarded-voice-consent", "Guarded-Line Voice Consent (Draft)"],
];

// ---------------------------------------------------------------- markdown expansion
/** @type {Record<string, string>} */
const LANG = { ".sh": "bash", ".ts": "ts", ".js": "js", ".mjs": "js", ".py": "python", ".json": "json", ".html": "html", ".rs": "rust", ".toml": "toml", ".yaml": "yaml", ".yml": "yaml", ".md": "markdown" };

/** @param {string} text @param {string} name @param {string} file */
function region(text, name, file) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => new RegExp(`#region ${name}\\b`).test(l));
  const end = lines.findIndex((l, i) => i > start && /#endregion\b/.test(l));
  if (start < 0 || end < 0) throw new Error(`${file}: no #region ${name}`);
  const body = lines.slice(start + 1, end);
  const indent = Math.min(...body.filter((l) => l.trim()).map((l) => (l.match(/^ */)?.[0] ?? "").length));
  return body.map((l) => l.slice(indent)).join("\n");
}

function errorsTable() {
  /** @type {Record<string, { http: number; description: string }>} */
  const errors = JSON.parse(readFileSync(join(repo, "spec/errors.json"), "utf8"));
  return ["| Code | HTTP | Meaning |", "|---|---:|---|", ...Object.entries(errors).map(([code, e]) => `| \`${code}\` | ${e.http} | ${e.description} |`)].join("\n");
}

/** Expands include/embed/errors-table markers. Returns Markdown.
 *  @param {string} md @param {string} from */
export function expand(md, from) {
  return md
    .replace(/<!--\s*include:\s*([^\s#]+)(?:#([\w-]+))?\s*-->/g, (_m, path, name) => {
      const file = join(docsDir, path);
      if (!existsSync(file)) throw new Error(`${from}: include not found: ${path}`);
      let text = readFileSync(file, "utf8").replace(/\s+$/, "");
      if (name) text = region(text, name, path);
      const fence = text.includes("```") ? "````" : "```";
      return `${fence}${LANG[extname(path)] ?? ""} title="${path}"\n${text}\n${fence}`;
    })
    .replace(/<!--\s*embed:\s*(\S+)\s*-->/g, (_m, path) => {
      const file = join(docsDir, path);
      if (!existsSync(file)) throw new Error(`${from}: embed not found: ${path}`);
      return readFileSync(file, "utf8").replace(/^(#{1,5}) /gm, "#$1 ");
    })
    .replace(/<!--\s*errors-table\s*-->/g, errorsTable);
}

// ---------------------------------------------------------------- rendering
/** @param {string} s */
const slugify = (s) => s.toLowerCase().replace(/<[^>]+>/g, "").replace(/&\w+;/g, "").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-");
/** @type {Record<string, string>} */
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
/** @param {string} s */
export const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ENTITIES[c] ?? c);

/** A Marked instance with numbered heading ids and titled code blocks linking to the repo. */
export function makeMarked(repoUrl = "https://github.com/curtcox/subetha") {
  /** @type {Map<string, number>} */
  const seen = new Map();
  return new Marked({
    gfm: true,
    renderer: {
      heading({ tokens, depth }) {
        const html = this.parser.parseInline(tokens);
        let id = slugify(html) || "section";
        const n = seen.get(id) ?? 0;
        seen.set(id, n + 1);
        if (n) id += `-${n}`;
        return `<h${depth} id="${id}"><a class="anchor" href="#${id}">${html}</a></h${depth}>\n`;
      },
      code({ text, lang }) {
        const [language, ...rest] = (lang ?? "").split(/\s+/);
        const title = /title="([^"]+)"/.exec(rest.join(" "))?.[1];
        const src = title ? `<div class="code-title"><a href="${repoUrl}/blob/main/docs/${title}">${escapeHtml(title)}</a></div>` : "";
        return `<figure class="code">${src}<pre><code${language ? ` class="language-${escapeHtml(language)}"` : ""}>${escapeHtml(text)}</code></pre></figure>\n`;
      },
    },
  });
}

/** @param {string} md */
export const firstParagraph = (md) => {
  const p = md.replace(/^#.*$/m, "").split(/\n\s*\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#") && !s.startsWith("<!--") && !s.startsWith("|") && !s.startsWith("```"));
  const text = (p ?? "").replace(/^>\s?/gm, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*]/g, "").replace(/\s+/g, " ").trim();
  return text.length <= 200 ? text : text.slice(0, 200).replace(/\s+\S*$/, "") + "…";
};
