// The relay's core doesn't know about chat (CORE_BOUNDARY_PLAN.md §4): chat takes part through its
// profile. This finds each place outside chat's own files that imports chat's code, reads
// `policy.chat` or the `chat` header, uses chat's Durable Objects, or names its tables, tools or
// routes. scripts/core-boundary.json has what is left of each file's, which may only go down;
// --base REV also refuses a change that raises it. --update writes the current counts.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { parseArgs } from "node:util";
import {
  isExportDeclaration, isImportDeclaration, isNoSubstitutionTemplateLiteral, isPropertyAccessExpression,
  isPropertyAssignment, isStringLiteral, isTemplateHead, isTemplateMiddle, isTemplateTail,
} from "typescript/ast";
import { visitWorkerSources } from "./lib/worker-sources.mjs";

const baselinePath = "scripts/core-boundary.json";
const { values: { base, update } } = parseArgs({ options: { base: { type: "string" }, update: { type: "boolean" } } });

/** Chat's own files, from workers/api/src. */
const chat = /^(?:chat\/|chat-directory-queries\.ts|member\.ts|mcp-chat(?:-base)?\.ts|mcp-workspace\.ts|durable\/(?:workspace|search|topic-chat|topic-archive|topic-search))/;
/** Files that name every part of the relay: the profiles, and what the Worker exports. */
const lists = new Set(["profiles.ts", "index.ts"]);
/** What is charged and written to the ledger keeps its names (B5): the list of ledger references, and these. */
const ledgerNames = "ledger-refs.ts";
const keptNames = new Set(["chat_thumbnail", "sku=chat_thumbnail", "chat_feed"]);

/** @type {Map<string, string[]>} */
const found = new Map();
visitWorkerSources((node, { path, source, where }) => {
  if (chat.test(path) || lists.has(path) || path === ledgerNames) return;
  /** @param {string} what */
  const add = (what) => found.set(path, [...(found.get(path) ?? []), `${where()}: ${what}`]);
  if ((isImportDeclaration(node) || isExportDeclaration(node)) && node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) {
    const from = node.moduleSpecifier.text;
    if (from === "@subetha/sdk/chat" || (from.startsWith(".") && chat.test(normalize(join(dirname(path), from))))) add(`imports ${from}`);
  } else if (isPropertyAccessExpression(node)) {
    const name = node.name.text;
    // `chat.id` is Telegram's, and so is `chat_id`.
    const telegram = name === "chat" && isPropertyAccessExpression(node.parent) && node.parent.name.text === "id";
    if (telegram) return;
    if (name === "chat" || name === "WORKSPACE" || name === "SEARCH") add(`uses .${name}`);
  } else if (isPropertyAssignment(node) && /^chat_(?!id$)[a-z_]+$/.test(node.name.getText(source))) {
    add(`names ${node.name.getText(source)}`);
  } else if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node) || isTemplateHead(node) || isTemplateMiddle(node) || isTemplateTail(node)) {
    const named = /\bchat_(?!id\b)[a-z_]+|\/v1\/chat\b/.exec(node.text);
    if (named && !keptNames.has(node.text)) add(`names ${named[0]}`);
  }
});

const counts = Object.fromEntries([...found].map(([path, uses]) => /** @type {const} */ ([path, uses.length])).sort(([a], [b]) => (a < b ? -1 : 1)));
if (update) writeFileSync(baselinePath, `${JSON.stringify(counts, null, 2)}\n`);

/** @type {Record<string, number>} */
const allowed = JSON.parse(readFileSync(baselinePath, "utf8"));
/** @type {Record<string, number>} */
const prior = base ? JSON.parse(execFileSync("git", ["show", `${base}:${baselinePath}`], { encoding: "utf8" })) : allowed;
/** @type {string[]} */
const errors = [];
for (const [path, uses] of found) {
  const cap = allowed[path] ?? 0;
  if (uses.length > cap) errors.push(`workers/api/src/${path} uses chat in ${uses.length} places, not the ${cap} in ${baselinePath}. Give chat's profile the work instead (CORE_BOUNDARY_PLAN.md §3):\n  ${uses.join("\n  ")}`);
}
for (const [path, cap] of Object.entries(allowed)) {
  const now = counts[path] ?? 0;
  if (now < cap) errors.push(`${baselinePath}: lower ${path} from ${cap} to ${now} (node scripts/check-core-boundary.mjs --update)`);
  if (cap > (prior[path] ?? 0)) errors.push(`${baselinePath}: cannot raise ${path} from ${prior[path] ?? 0} to ${cap}`);
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
