#!/usr/bin/env node
// subetha's share of the four sites' federated docs (devicebasedauth.org todo/interactive_docs.md
// §3, §6, DX6; spec/docs-manifest.md): the dba-docs/1 manifest, the dba-docs-search/1 index, and
// the generated reference (operations, errors, prices, MCP tools) and concept pages their entries
// point at. Formats come from the vendored docs kit (public/docs-kit/, refreshed with
// `node ../device-based-auth/scripts/sync-docs-kit.mjs --version X.Y.Z --from ../device-based-auth
// --to apps/site/public/docs-kit`), so this file only gathers sources and renders page bodies.
//
// Sources: spec/openapi.yaml (operations), spec/errors.json, pricing/generated/prices.json,
// spec/tools.json (the MCP catalog), docs/*.md in NAV order (guides, with their sections) and
// docs/concepts/*.md (concepts, front matter per spec/docs-manifest.md §4.2).
//
//   node docs-index.mjs           → rewrites the committed apps/site/docs-index/*.json
//   node docs-index.mjs --check   → only reports drift (test/docs-index.test.ts fails on it)
//
// build.mjs calls buildDocsIndex() and writes the same files, plus the pages, into public/docs/.
// devicebasedauth.org's scripts/sync-docs-manifests.mjs reads the committed copies.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { docsDir, expand, firstParagraph, makeMarked, NAV } from "./docs-lib.mjs";
import * as escape from "./public/docs-kit/escape.js";
import * as frontMatter from "./public/docs-kit/front-matter.js";
import * as ids from "./public/docs-kit/ids.js";
import * as manifest from "./public/docs-kit/manifest.js";
import * as markdown from "./public/docs-kit/markdown.js";
import * as publish from "./public/docs-kit/publish.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
/** Where the manifest and search index are committed (DBA's manifest sync reads them here). */
export const INDEX_DIR = join(here, "docs-index");

const SITE = "subetha";
const ORIGIN = "https://subetha.us";
const SIBLINGS = ["https://devicebasedauth.org", "https://hashbin.org", "https://cronly.org"];
const SYNONYMS = {
  "api key": ["token"],
  token: ["api key", "credential"],
  channel: ["topic"],
  notification: ["push", "message"],
  push: ["webpush", "apns", "fcm"],
  encryption: ["e2ee", "key"],
  e2ee: ["encryption"],
  webhook: ["endpoint", "ingest"],
  cost: ["price", "microdollars"],
  money: ["balance", "price"],
};
const KIT_VERSION = JSON.parse(readFileSync(join(here, "public/docs-kit/integrity.json"), "utf8")).version;
const { escapeHtml: esc, safeHref } = escape;
const METHODS = ["get", "put", "post", "delete", "patch", "head", "options"];

/** The SKU an operation always charges, where one SKU names its price (others vary by what they do). */
const OPERATION_PRICES = { publish: "publish", publishPut: "publish", publishJson: "publish", askTopic: "ask" };

/** Concepts an operation's path belongs to (shown as "Related", and as "Used by" on the concept). */
const OPERATION_CONCEPTS = [
  [/^\/(\{topic\})?$/, ["publish", "topic"]],
  [/^\/\{topics\}\/(json|sse|raw|ws)$/, ["subscribe"]],
  [/^\/v1\/topics/, ["topic"]],
  [/^\/v1\/tokens/, ["token"]],
  [/^\/v1\/endpoints/, ["endpoint"]],
  [/^\/v1\/subscriptions/, ["subscription"]],
  [/^\/v1\/ack$/, ["escalation"]],
  [/^\/v1\/keys/, ["e2ee-keys"]],
  [/^\/v1\/ingest/, ["ingest"]],
];

/** Typed links from guides (docs/*.md carry no front matter, so they are listed here). */
const GUIDE_LINKS = {
  concepts: { explains: ["topic", "publish", "subscribe", "transport", "endpoint", "subscription", "escalation"] },
  publishing: { explains: ["publish", "e2ee-keys"] },
  subscribing: { explains: ["subscribe"] },
  transports: { explains: ["transport", "endpoint", "subscription"] },
  tokens: { explains: ["token", "topic", "quiet-hours"] },
  alerts: { explains: ["escalation"] },
  devices: { see_also: ["e2ee-keys", "token"] },
};
const concept = (slug) => `${SITE}:concept/${slug}`;

const LIST_PAGES = {
  operation: ["operations", "Operations", "Every HTTP route in spec/openapi.yaml, its access and its price."],
  error: ["errors", "Error codes", "The stable error codes in spec/errors.json, with their HTTP status."],
  price: ["prices", "Prices", "Every SKU at the standard tier, in micro-dollars (µ$)."],
  tool: ["tools", "MCP tools", "Every tool on the MCP server at /mcp."],
};

function accessOf(op, globalSecurity) {
  const security = op.security ?? globalSecurity;
  if (!security.length || security.every((s) => !Object.keys(s).length)) return "public";
  if (op.security === undefined) return "credential";
  return security.flatMap((s) => Object.keys(s)).join(" or ");
}

function operationEntries() {
  const spec = parseYaml(readFileSync(join(repo, "spec/openapi.yaml"), "utf8"), { merge: true });
  const entries = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!METHODS.includes(method)) continue;
      if (!op.operationId) throw new Error(`spec/openapi.yaml: ${method.toUpperCase()} ${path} has no operationId`);
      const sku = OPERATION_PRICES[op.operationId];
      const concepts = OPERATION_CONCEPTS.filter(([pattern]) => pattern.test(path)).flatMap(([, slugs]) => slugs).map(concept);
      const uses = [...(sku ? [`${SITE}:price/${sku}`] : []), ...concepts];
      const access = accessOf(op, spec.security ?? []);
      entries.push({
        id: `${SITE}:op/${op.operationId}`, kind: "operation", site: SITE, title: `${method.toUpperCase()} ${path}`,
        summary: publish.firstSentence(`${(op.summary ?? op.operationId).replace(/\.$/, "")}.`),
        url: `/docs/api/operations.html#${op.operationId}`, status: op.deprecated ? "beta" : "stable",
        method: method.toUpperCase(), path, access, billable: sku ? `${SITE}:price/${sku}` : null,
        links: uses.length ? { uses } : {}, _anchor: op.operationId,
        _render: { detail: op.description ? publish.firstSentence(op.description.replace(/`/g, "")) : "" },
      });
    }
  }
  return entries;
}

function errorEntries() {
  const errors = JSON.parse(readFileSync(join(repo, "spec/errors.json"), "utf8"));
  return Object.entries(errors).map(([code, e]) => ({
    id: `${SITE}:error/${code}`, kind: "error", site: SITE, title: code, summary: publish.firstSentence(e.description),
    url: `/docs/api/errors.html#${code}`, status: "stable", http_status: e.http, links: {},
  }));
}

/**
 * Prices at the standard tier. Action SKUs are whole micro-dollars per unit; rent SKUs accrue in
 * nano-dollars per unit, so they are quoted per 1,000 units to stay whole.
 */
function priceEntries() {
  const { skus } = JSON.parse(readFileSync(join(repo, "pricing/generated/prices.json"), "utf8"));
  return Object.entries(skus).map(([sku, s]) => {
    const nanos = s.price_nanos.standard;
    const rent = s.charge === "rent";
    const microdollars = rent ? nanos : Math.ceil(nanos / 1000);
    const per = rent ? `1,000 ${s.unit}s` : s.unit;
    return {
      id: `${SITE}:price/${sku}`, kind: "price", site: SITE, title: sku,
      summary: publish.firstSentence(`${s.description.replace(/\.$/, "")}: ${microdollars} µ$ per ${per} at the standard tier.`),
      url: `/docs/api/prices.html#${sku}`, status: "stable", microdollars, links: {},
      _render: { unit: per, detail: `Bulk tier: ${rent ? s.price_nanos.bulk : Math.ceil(s.price_nanos.bulk / 1000)} µ$; volume tier: ${rent ? s.price_nanos.volume : Math.ceil(s.price_nanos.volume / 1000)} µ$ per ${per}.` },
    };
  });
}

function toolEntries() {
  const catalog = JSON.parse(readFileSync(join(repo, "spec/tools.json"), "utf8"));
  return catalog.tools.map((tool) => ({
    id: `${SITE}:tool/${tool.name}`, kind: "tool", site: SITE, title: tool.title || tool.name, summary: publish.firstSentence(tool.description),
    url: `/docs/api/tools.html#${tool.name}`, status: "stable", links: {}, _render: { annotations: tool.annotations },
  }));
}

/** Guides: every docs/*.md in the sidebar, with its h2/h3 sections as search records. */
function guideEntries() {
  return NAV.map(([slug, navTitle]) => {
    const md = expand(readFileSync(join(docsDir, `${slug}.md`), "utf8"), `docs/${slug}.md`);
    const title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? navTitle;
    const page = publish.readHtmlPage(`<title>${esc(title)}</title><main>${makeMarked().parse(md)}</main>`, `docs/${slug}.md`);
    const links = Object.fromEntries(Object.entries(GUIDE_LINKS[slug] ?? {}).map(([type, slugs]) => [type, slugs.map(concept)]));
    return {
      id: `${SITE}:guide/${slug}`, kind: "guide", site: SITE, title: navTitle, summary: publish.firstSentence(firstParagraph(md) || title),
      url: `/docs/${slug}.html`, status: "stable", links, _render: { page },
    };
  });
}

/** Concepts: docs/concepts/<slug>.md, one each (spec/docs-manifest.md §4.2). */
function conceptEntries() {
  const dir = join(docsDir, "concepts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".md") && name !== "README.md").sort().map((name) => {
    const { data, body } = frontMatter.splitFrontMatter(readFileSync(join(dir, name), "utf8"), `docs/concepts/${name}`);
    const slug = name.slice(0, -3);
    const links = {};
    for (const type of ids.LINK_TYPES) if (Array.isArray(data.links?.[type]) && data.links[type].length) links[type] = [...data.links[type]];
    return {
      id: ids.makeId(SITE, "concept", slug), kind: "concept", site: SITE, title: String(data.title || slug), summary: String(data.summary || ""),
      url: `/docs/concepts/${slug}.html`, status: data.status || "stable", links, _render: { body },
    };
  });
}

/** One entry's section on a reference page. */
function section(entry, link) {
  const anchor = entry.url.split("#")[1];
  const facts = [];
  if (entry.kind === "operation") {
    facts.push(`<dt>Access</dt><dd>${entry.access === "public" ? "Public: no credential needed." : entry.access === "credential" ? 'A credential: an API token, a DBA device or a device signature (<a href="/docs/tokens.html">Tokens &amp; policies</a>).' : esc(entry.access)}</dd>`);
    facts.push(`<dt>Price</dt><dd>${entry.billable ? link(entry.billable) : 'By what it does: see <a href="/docs/pricing.html">Pricing</a>.'}</dd>`);
    facts.push(`<dt>operationId</dt><dd><code>${esc(ids.slugOf(entry.id))}</code></dd>`);
  }
  if (entry.kind === "error") facts.push(`<dt>HTTP</dt><dd>${esc(entry.http_status)}</dd>`);
  if (entry.kind === "price") facts.push(`<dt>Price</dt><dd>${esc(entry.microdollars)} µ$ per ${esc(entry._render.unit)}</dd>`);
  if (entry.kind === "tool" && entry._render.annotations) facts.push(`<dt>Effect</dt><dd>${entry._render.annotations.readOnlyHint ? "Read-only" : "Changes state"}${entry._render.annotations.destructiveHint ? ", destructive" : ""}</dd>`);
  const heading = entry.kind === "operation" ? `<code>${esc(entry.method)} ${esc(entry.path)}</code>` : `<code>${esc(ids.slugOf(entry.id))}</code>`;
  const related = [...(entry.links.uses ?? []), ...(entry.links.see_also ?? [])];
  const used = entry.links.used_by ?? [];
  const detail = entry._render?.detail && entry._render.detail !== entry.summary ? `<p>${esc(entry._render.detail)}</p>` : "";
  return `<section id="${esc(anchor)}" data-ref="${esc(entry.id)}"><h2><a class="anchor" href="#${esc(anchor)}">${heading}</a></h2><p>${esc(entry.summary)}</p>${detail}<dl class="docs-facts">${facts.join("")}</dl>${related.length ? `<p>Related: ${related.map(link).join(", ")}</p>` : ""}${used.length ? `<p>Used by: ${used.map(link).join(", ")}</p>` : ""}</section>`;
}

/**
 * Build subetha's docs entries, pages and index files in memory.
 * @returns {{ entries: object[], pages: Map<string, { title: string, description: string, body: string }>, files: Map<string, string>, problems: string[] }}
 *   pages keyed by site path (/docs/api/operations.html), files by name under /docs/
 */
export function buildDocsIndex() {
  const problems = [];
  const concepts = conceptEntries();
  const guides = guideEntries();
  const entries = [...operationEntries(), ...errorEntries(), ...priceEntries(), ...toolEntries(), ...guides, ...concepts];
  manifest.addReverseLinks(entries);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const link = (id) => `<a href="${esc(safeHref(byId.get(id)?.url ?? "#"))}" data-ref="${esc(id)}">${esc(byId.get(id)?.title ?? id)}</a>`;
  const pages = new Map();

  // Reference pages, one per kind.
  const groups = [];
  for (const [kind, [name, title, lead]] of Object.entries(LIST_PAGES)) {
    const list = entries.filter((entry) => entry.kind === kind).sort((a, b) => a.id.localeCompare(b.id));
    groups.push({ name, title, lead, count: list.length });
    pages.set(`/docs/api/${name}.html`, { title: `${title} · API reference`, description: lead, body: `<h1>${esc(title)}</h1>\n<p>${esc(lead)} Generated from the source; see <a href="/docs/api/">the reference index</a>.</p>\n${list.map((entry) => section(entry, link)).join("\n")}` });
  }
  const cards = (items) => `<ul>${items.join("")}</ul>`;
  pages.set("/docs/api/index.html", {
    title: "API reference (generated)", description: "Every operation, error code, price and MCP tool, generated from the source.",
    body: `<h1>API reference (generated)</h1>\n<p>Generated from <code>spec/openapi.yaml</code>, <code>spec/errors.json</code>, the price table and the MCP tool catalog, so it cannot list something that does not exist. The search below also covers the docs of devicebasedauth.org, hashbin.org and cronly.org.</p>\n<div id="docs-search" data-docs-search></div>\n<script type="module" src="/docs-search.js"></script>\n${cards([...groups.map((g) => `<li><a href="/docs/api/${g.name}.html">${esc(g.title)}</a> (${g.count}): ${esc(g.lead)}</li>`), `<li><a href="/docs/concepts/">Concepts</a> (${concepts.length}): each idea, explained once.</li>`])}`,
  });

  // Concept pages.
  const conceptHeadings = new Map();
  for (const entry of concepts) {
    const rendered = markdown.renderMarkdown(entry._render.body, { resolve: (id) => byId.get(id)?.url ?? null, headingOffset: 1 });
    conceptHeadings.set(entry.id, rendered.headings.map((heading) => heading.text));
    const related = [...(entry.links.uses ?? []), ...(entry.links.see_also ?? [])];
    const used = entry.links.used_by ?? [];
    pages.set(entry.url, { title: entry.title, description: entry.summary, body: `<h1>${esc(entry.title)}</h1>\n<p><strong>${esc(entry.summary)}</strong></p>\n${rendered.html}\n${related.length ? `<h2 id="related">Related</h2>${cards(related.map((id) => `<li>${link(id)}</li>`))}` : ""}${used.length ? `<h2 id="used-by">Used by</h2>${cards(used.map((id) => `<li>${link(id)}</li>`))}` : ""}` });
  }
  pages.set("/docs/concepts/index.html", { title: "Concepts", description: "Each idea, explained once.", body: `<h1>Concepts</h1>\n<p>Each idea, explained once, with the operations, prices and tools that use it. The <a href="/docs/concepts.html">concepts guide</a> walks through them in order.</p>\n${cards([...concepts].sort((a, b) => a.title.localeCompare(b.title)).map((entry) => `<li><a href="${esc(entry.url)}">${esc(entry.title)}</a>: ${esc(entry.summary)}</li>`))}` });

  // Manifest and search index, from the kit.
  const built = publish.manifestFiles({ site: SITE, origin: ORIGIN, generatedBy: `docs-kit ${KIT_VERSION}` }, entries);
  problems.push(...built.problems);
  const files = new Map(built.files);
  const records = entries.flatMap((entry) => publish.entryRecords(entry, entry.kind === "guide" ? { page: entry._render.page } : entry.kind === "concept" ? { headings: conceptHeadings.get(entry.id), body: entry._render.body.replace(/[#`*_>|-]+/g, " ").replace(/\s+/g, " ") } : {}));
  for (const [name, content] of publish.searchIndexFiles({ site: SITE, origin: ORIGIN, siblings: SIBLINGS, synonyms: SYNONYMS }, records)) files.set(name, content);

  // Every typed link and every ID link in a concept body must resolve to one of this site's
  // entries (no other site's ids until docs/sibling-manifests/ exists here).
  const check = (id, where) => { if (!ids.parseId(id)) problems.push(`${where}: malformed id ${id}`); else if (!byId.has(id)) problems.push(`${where}: link to ${id} does not resolve`); };
  for (const entry of entries) for (const [type, targets] of Object.entries(entry.links ?? {})) if (type !== "used_by") for (const id of targets) check(id, `${entry.id} links.${type}`);
  for (const entry of concepts) for (const match of entry._render.body.matchAll(/\]\(((?:dba|hashbin|cronly|subetha|x):[a-z]+\/[^)\s]+)\)/g)) check(match[1], `${entry.id} body`);
  return { entries, pages, files, problems };
}

/** The kit's dba-docs/1 validator, for the drift test. */
export const manifestProblems = manifest.manifestProblems;

/** Differences between built index files and the committed ones in INDEX_DIR. */
export function driftProblems(files) {
  const problems = [];
  for (const [name, content] of files) {
    const path = join(INDEX_DIR, name);
    if (!existsSync(path) || readFileSync(path, "utf8") !== content) problems.push(`apps/site/docs-index/${name} is out of date`);
  }
  for (const name of existsSync(INDEX_DIR) ? readdirSync(INDEX_DIR) : []) if (!files.has(name)) problems.push(`apps/site/docs-index/${name} is no longer generated`);
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { files, problems } = buildDocsIndex();
  if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
  if (process.argv.includes("--check")) {
    const drift = driftProblems(files);
    if (drift.length) { console.error(`${drift.join("\n")}\nRun: node apps/site/docs-index.mjs`); process.exit(1); }
    console.log("docs index is up to date");
  } else {
    rmSync(INDEX_DIR, { recursive: true, force: true });
    mkdirSync(INDEX_DIR, { recursive: true });
    for (const [name, content] of files) writeFileSync(join(INDEX_DIR, name), content);
    console.log(`wrote ${files.size} files to apps/site/docs-index/`);
  }
}
