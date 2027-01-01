#!/usr/bin/env node
// Static docs builder (PLAN §10, §13). Dependency-light: just `marked`.
//
//   node build.mjs                      → apps/site/public/{docs/*.html,docs/*.md,llms.txt,llms-full.txt,openapi.yaml}
//   node build.mjs --out ../../site-build --base /subetha/ --pages
//                                        → a self-contained GitHub Pages site (adds the landing page,
//                                          build info, and the pricing report; links the console on
//                                          the production app)
//
// Options (or env): --out (SITE_OUT), --base (SITE_BASE, default "/"), --site-url (SITE_URL, the
// public URL of this build, default https://subetha.us), --app-url (APP_URL, where the console
// and API live, default https://subetha.us), --pages, --test-results DIR.
//
// Markdown extensions:
//   <!-- include: samples/x.sh -->            fenced code from a file (paths relative to docs/)
//   <!-- include: samples/x.ts#snippet -->    only the lines between "#region snippet" and "#endregion"
//   <!-- embed: ../pricing/generated/report.md -->  inline another Markdown file (headings demoted)
//   <!-- errors-table -->                     the error codes from spec/errors.json
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { parse as parseYaml } from "yaml";
import { buildDocsIndex, linkIds, llmsDocsText } from "./docs-index.mjs";
import { docsDir, escapeHtml, expand, firstParagraph, LEGAL, makeMarked as makeMarkedFor, NAV } from "./docs-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const publicDir = join(here, "public");

// ---------------------------------------------------------------- options
const argv = process.argv.slice(2);
/** @param {string} name @param {string} env @param {string} dflt */
const opt = (name, env, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return (i >= 0 ? argv[i + 1] : undefined) ?? process.env[env] ?? dflt;
};
const out = join(process.cwd(), opt("out", "SITE_OUT", relative(process.cwd(), publicDir)));
const base = opt("base", "SITE_BASE", "/").replace(/\/?$/, "/");
const siteUrl = opt("site-url", "SITE_URL", "https://subetha.us").replace(/\/$/, "");
const appUrl = opt("app-url", "APP_URL", "https://subetha.us").replace(/\/$/, "");
const pages = argv.includes("--pages");
const testResults = opt("test-results", "TEST_RESULTS", "");
// Built sample apps to publish on Pages (PLAN §13): expo/ (the React Native sample's web export)
// and android/*.apk. Whatever is missing is described with build instructions instead.
const sampleBuilds = opt("samples", "SAMPLE_BUILDS", "");
const REPO_URL = `https://github.com/${process.env.GITHUB_REPOSITORY ?? "curtcox/subetha"}`;
const makeMarked = () => makeMarkedFor(REPO_URL);

// ---------------------------------------------------------------- navigation
// NAV (the sidebar), Markdown expansion and rendering live in docs-lib.mjs, shared with docs-index.mjs.
const listed = new Set(NAV.map(([s]) => s));
const onDisk = readdirSync(docsDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
const missing = onDisk.filter((s) => !listed.has(s) && s !== "README");
if (missing.length) throw new Error(`docs not in NAV (apps/site/docs-lib.mjs): ${missing.join(", ")}`);
for (const [slug] of [...NAV, ...LEGAL]) if (!existsSync(join(docsDir, `${slug}.md`))) throw new Error(`docs/${slug}.md is in NAV but doesn't exist`);

// ---------------------------------------------------------------- rendering
/** Rewrites relative .md links to .html and root-absolute links to the base path. @param {string} html */
function fixLinks(html) {
  return html
    .replace(/href="(?!https?:|mailto:|#|\/)([^"]+?)\.md(#[^"]*)?"/g, 'href="$1.html$2"')
    .replace(/(href|src|srcset)="\/(?!\/)/g, `$1="${base}`);
}

/** @param {string} rel */
function header(rel) {
  return `<header><a class="brand" href="${rel}index.html"><img class="brand-mark" src="${rel}static/icon-192.png" alt="" width="24" height="24">SubEtha</a><nav><a href="${rel}docs/">Docs</a><a href="${rel}docs/pricing.html">Pricing</a><a href="${rel}docs/api.html">API</a><a href="${rel}tools/">Tools</a><a href="${rel}llms.txt">llms.txt</a><a href="${REPO_URL}">GitHub</a></nav><span class="spacer"></span><a href="${appUrl}/console/">Console →</a></header>`;
}

/** The docs kit's search box (public/docs-search.js mounts it; module scripts only, no inline code). */
const SEARCH_BOX = `<div id="docs-search" data-docs-search></div>\n<script type="module" src="/docs-search.js"></script>`;

/** @param {{ title: string; body: string; slug?: string; rel: string; sidebar?: boolean; description?: string }} opts */
function page({ title, body, slug, rel, sidebar = true, description = "" }) {
  /** @param {readonly [string, string][]} items */
  const nav = (items) => items.map(([s, t]) => `<li><a href="${rel}docs/${s}.html"${s === slug ? ' aria-current="page"' : ""}>${escapeHtml(t)}</a></li>`).join("");
  const side = sidebar ? `<nav class="sidebar" aria-label="Docs"><ul>${nav(NAV)}</ul><p class="muted">Legal</p><ul>${nav(LEGAL)}</ul><p class="muted">Machine-readable</p><ul><li><a href="${rel}openapi.yaml">openapi.yaml</a></li><li><a href="${rel}llms.txt">llms.txt</a></li><li><a href="${rel}llms-full.txt">llms-full.txt</a></li><li><a href="${rel}llms-docs.txt">llms-docs.txt</a></li><li><a href="${rel}docs/api/">Generated reference</a></li><li><a href="${rel}docs/concepts/">Concepts, one per page</a></li><li><a href="${rel}docs/manifest.json">Docs manifest</a></li></ul></nav>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · SubEtha</title>
${description ? `<meta name="description" content="${escapeHtml(description)}">\n` : ""}<link rel="stylesheet" href="${rel}style.css">${sidebar ? `<link rel="stylesheet" href="${rel}docs-kit/kit.css">` : ""}
<link rel="icon" href="${rel}favicon.ico" sizes="48x48">
<link rel="icon" href="${rel}static/icon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="${rel}static/icon-180.png">
${slug ? `<link rel="alternate" type="text/markdown" href="${rel}docs/${slug}.md">\n` : ""}</head>
<body${base !== "/" ? ` data-docs-base="${escapeHtml(base)}"` : ""}>
${header(rel)}
<div class="${sidebar ? "docs" : "docs single"}">${side}<main class="doc">
${body}
${slug ? `<p class="muted edit"><a href="${REPO_URL}/edit/main/docs/${slug}.md">Edit this page</a> · <a href="${rel}docs/${slug}.md">Markdown</a></p>` : ""}
</main></div>
</body>
</html>
`;
}

// ---------------------------------------------------------------- build
/** @param {string} rel @param {string} content */
const write = (rel, content) => {
  const p = join(out, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};

rmSync(join(out, "docs"), { recursive: true, force: true }); // only generated files live here

// Federated docs (devicebasedauth.org DX6): the dba-docs/1 manifest and search index (the same
// files committed in apps/site/docs-index/, which test/docs-index.test.ts keeps in step), and the
// generated reference and concept pages their entries point at. Built first: guides link to ids
// (`[Publish](subetha:op/publish)`, `[Sign in](dba:concept/sign-in)`), which it resolves and checks.
const docsIndex = buildDocsIndex();
if (docsIndex.problems.length) throw new Error(`docs index:\n${docsIndex.problems.join("\n")}`);

const docs = [];
for (const [slug, navTitle] of [...NAV, ...LEGAL]) {
  const raw = readFileSync(join(docsDir, `${slug}.md`), "utf8");
  const md = linkIds(expand(raw, `docs/${slug}.md`), docsIndex.resolveUrl);
  const title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? navTitle;
  const rel = "../".repeat(slug.split("/").length);
  let body = /** @type {string} */ (makeMarked().parse(md));
  if (slug === "index") body = body.replace("</h1>", `</h1>\n${SEARCH_BOX}`);
  body = fixLinks(body);
  const description = firstParagraph(md);
  write(`docs/${slug}.html`, page({ title, body, slug, rel, description }));
  write(`docs/${slug}.md`, md);
  docs.push({ slug, title, navTitle, md, description });
}
// /docs/ → index.html already; nothing else to do.

for (const [path, { title, description, body }] of docsIndex.pages) {
  const rel = "../".repeat(path.split("/").length - 2);
  write(path.slice(1), page({ title, description, rel, body: fixLinks(`<div class="docs-kit">${body}</div>`) }));
}
for (const [name, content] of docsIndex.files) write(`docs/${name}`, content);

// llms.txt (https://llmstxt.org) and llms-full.txt
// Tool names from spec/tools.json (generated from the worker's catalog and drift-checked), so this list can't go stale.
const mcpTools = /** @type {{ tools: { name: string }[] }} */ (JSON.parse(readFileSync(join(repo, "spec/tools.json"), "utf8"))).tools.map((t) => t.name).join(", ");
/** @param {string} slug @param {string} t @param {string} d */
const link = (slug, t, d) => `- [${t}](${siteUrl}/docs/${slug}.md)${d ? `: ${d}` : ""}`;
const main = docs.filter((d) => !d.slug.startsWith("legal/"));
const legal = docs.filter((d) => d.slug.startsWith("legal/"));
write("llms.txt", `# SubEtha

> SubEtha is a hosted, ntfy-compatible pub/sub relay: publish to a topic and every subscribed device receives it over whatever transport works (WebSocket, SSE, Web Push, APNs, FCM, webhooks, email, Slack, SMS, voice, MCP, Reticulum/LXMF), with prepaid per-message pricing.

- Publish: \`curl -H "Authorization: Bearer $TOKEN" -d "hi" ${appUrl}/@handle/topic\`. Subscribe: \`GET /@handle/topic/json\` (NDJSON), \`/sse\`, \`/raw\`, \`/ws\`, or \`?poll=1\`.
- Every request is prepaid. \`X-Dry-Run: 1\` returns the route plan and cost without sending. Errors are JSON with a stable \`error\` code; 402 means the balance can't cover the worst-case cost.
- Agents: a remote MCP server at ${appUrl}/mcp (Streamable HTTP, POST). Tools: ${mcpTools}; plus a \`cmd__<workspace>__<command>\` tool per registered chat command. Authenticate with a scoped, spend-capped API token, or connect with OAuth through devicebasedauth.org (the 401's \`WWW-Authenticate\` points at \`/.well-known/oauth-protected-resource\`). Details: ${siteUrl}/docs/agents.md
- GitHub: ingest GitHub webhooks as thin events (\`POST /v1/ingest/github/{id}\`); an \`as_me\` endpoint posts messages as you through devicebasedauth.org's proxy (subetha holds no GitHub token): a comment on an issue or pull request (\`github_comment\`), a new issue (\`github_issue\`), a check run (\`github_check_run\`) or a \`repository_dispatch\` (\`github_dispatch\`); GitHub Actions publish with no stored secret through a devicebasedauth.org trust policy (\`curtcox/dba-actions/setup-dba\`); leaked \`se_\` tokens found by GitHub secret scanning are revoked for free. Guide: https://devicebasedauth.org/docs/github.html

## Docs

${main.map((d) => link(d.slug, d.navTitle, d.description)).join("\n")}

## API

- [OpenAPI 3.1](${siteUrl}/openapi.yaml): every HTTP route, header, and error code
- [MCP server](${appUrl}/mcp): Streamable HTTP, bearer auth
- [Error codes](${REPO_URL}/blob/main/spec/errors.json): stable machine-readable codes
- [Protocol spec](${REPO_URL}/blob/main/spec/README.md): envelope, canonical JSON, signatures, E2EE

## Optional

- [llms-full.txt](${siteUrl}/llms-full.txt): all docs in one file
- [llms-docs.txt](${siteUrl}/llms-docs.txt): every concept in full and an index of every docs entry (operations, error codes, prices, MCP tools, guides), generated from the docs manifest; the \`docs_search\` MCP tool searches the same entries
${legal.map((d) => link(d.slug, d.navTitle, "")).join("\n")}
`);
write("llms-full.txt", `# SubEtha documentation (all pages)\n\nSource: ${siteUrl}/docs/\n\n${docs.map((d) => `<!-- ${siteUrl}/docs/${d.slug}.md -->\n\n${d.md.trim()}\n`).join("\n---\n\n")}`);
// llms-docs.txt (devicebasedauth.org DX10): the docs kit's agent file, from the same entries as the manifest.
write("llms-docs.txt", llmsDocsText(docsIndex.entries));
copyFileSync(join(repo, "spec/openapi.yaml"), join(out, "openapi.yaml"));
// JSON copy for the console's API explorer (browsers have no YAML parser).
write("openapi.json", JSON.stringify(parseYaml(readFileSync(join(repo, "spec/openapi.yaml"), "utf8"), { merge: true })));

// Built-in tools (PLAN §10): pricing calculator and route simulator. src/ → tools/tools.js, which
// bundles the relay's own price table, planner, and telephony units.
await esbuild({ entryPoints: [join(here, "src/web.ts")], outfile: join(out, "tools/tools.js"), bundle: true, format: "iife", globalName: "SubEthaTools", platform: "browser", target: "es2022", minify: true, legalComments: "none", logLevel: "warning" });
// The Edge lab's QR decoder for browsers without BarcodeDetector (jsQR, Apache-2.0), served from our
// own origin and loaded only when needed: tools/jsqr.js → window.jsQR.
await esbuild({ stdin: { contents: 'import jsQR from "jsqr"; globalThis.jsQR = jsQR;', resolveDir: here }, outfile: join(out, "tools/jsqr.js"), bundle: true, format: "iife", platform: "browser", target: "es2022", minify: true, legalComments: "none", banner: { js: "/*! jsQR 1.4.0 | Apache-2.0 | https://github.com/cozmo/jsQR */" }, logLevel: "warning" });

// ---------------------------------------------------------------- GitHub Pages extras
if (pages) {
  // Static files from the production site, with root-absolute links moved under the base path.
  for (const f of ["index.html", "style.css", "sdk.js", "edge.js", "tools/index.html", "tools/pricing.html", "tools/simulator.html", "tools/edge.html", "status/index.html", "docs-search.js", "docs-base.js"]) {
    const src = join(publicDir, f);
    if (!existsSync(src)) continue;
    let text = readFileSync(src, "utf8");
    // The Pages copy of the status page polls the production API (so it works when the Worker is down).
    if (f === "status/index.html") text = text.replace('data-api=""', `data-api="${appUrl}"`);
    if (f.endsWith(".html")) text = text.replace(/href="\/console\/"/g, `href="${appUrl}/console/"`).replace(/"\/console\/(#[^"]*)?"/g, `"${appUrl}/console/$1"`).replace(/(href|src|srcset)="\/(?!\/)/g, `$1="${base}`);
    write(f, text);
  }
  if (existsSync(join(publicDir, "favicon.ico"))) copyFileSync(join(publicDir, "favicon.ico"), join(out, "favicon.ico"));
  if (existsSync(join(publicDir, "static"))) cpSync(join(publicDir, "static"), join(out, "static"), { recursive: true });
  cpSync(join(publicDir, "docs-kit"), join(out, "docs-kit"), { recursive: true });
  if (existsSync(join(publicDir, "sdk"))) cpSync(join(publicDir, "sdk"), join(out, "sdk"), { recursive: true });
  write("pricing-report.html", page({ title: "Pricing invariant report", rel: "", sidebar: false, body: /** @type {string} */ (makeMarked().parse(readFileSync(join(repo, "pricing/generated/report.md"), "utf8"))) }));
  write("build-info.html", page({ title: "Build info", rel: "", sidebar: false, body: buildInfo() }));
  write("samples/index.html", page({ title: "Sample apps", rel: "../", sidebar: false, body: samplesPage() }));
}

/** Whether --samples has the chat demo (apps/chat-demo). */
function hasChatDemo() {
  return !!sampleBuilds && existsSync(join(sampleBuilds, "chat-demo/index.html"));
}

/**
 * chat-demo/, and samples/: the live web sample, the React Native sample's web export, Android APKs, and how to
 * build the rest. Copies what --samples provides.
 */
function samplesPage() {
  // The web sample, loading the Pages copy of sdk.js and defaulting to the live relay.
  const web = readFileSync(join(repo, "samples/web/index.html"), "utf8")
    .replace('src="https://subetha.us/sdk.js"', `src="${base}sdk.js"`)
    .replaceAll("https://subetha.us", appUrl);
  write("samples/web/index.html", web);

  const builds = sampleBuilds && existsSync(sampleBuilds) ? sampleBuilds : null;
  const expo = builds && existsSync(join(builds, "expo/index.html"));
  if (expo) cpSync(join(builds, "expo"), join(out, "samples/expo"), { recursive: true });
  if (hasChatDemo()) cpSync(join(builds ?? "", "chat-demo"), join(out, "chat-demo"), { recursive: true });
  /** @type {Record<string, string>} */
  const apks = {};
  for (const name of ["doorbell-debug.apk", "doorbell-expo-debug-x86_64.apk"]) {
    const src = builds && join(builds, "android", name);
    if (src && existsSync(src)) {
      copyFileSync(src, join(out, "samples", name));
      apks[name] = `${(statSync(src).size / 1048576).toFixed(1)} MB`;
    }
  }
  /** @param {string} dir */
  const src = (dir) => `<a href="${REPO_URL}/tree/main/samples/${dir}">source</a>`;
  /** @param {string} name @param {string} what */
  const apk = (name, what) => (apks[name] ? `<a href="${name}">${what}</a> <span class="muted">(${apks[name]}, debug build from the latest Mobile SDKs run on main)</span>` : `<span class="muted">No APK in this build: CI attaches it to the <a href="${REPO_URL}/actions/workflows/mobile.yml">Mobile SDKs</a> run.</span>`);
  const rows = [
    ...(hasChatDemo() ? [["SubEtha Chat", `<a href="../chat-demo/">Open the chat demo</a>: the chat app in a sample workspace, where people and scripted agents ship a release together. No sign-in, and nothing leaves the page.`, `<a href="${REPO_URL}/tree/main/apps/chat-demo">source</a>`]] : []),
    ["Web", `<a href="web/">Open the web sample</a>: the doorbell with <code>&lt;subetha-feed&gt;</code>, <code>&lt;subetha-send&gt;</code> and <code>sdk.js</code>. Paste a token for ${escapeHtml(appUrl)}.`, src("web")],
    ["React Native (Expo)", `${expo ? `<a href="expo/">Open the web build</a> (the Doorbell tab, and the Edge tab's animated QR). ` : ""}${apk("doorbell-expo-debug-x86_64.apk", "Android development build with the Rust core")} (x86_64, for emulators). On a phone: <code>npm run core:android && npm install && npx expo run:android</code>.`, src("react-native")],
    ["Android (Kotlin)", `${apk("doorbell-debug.apk", "Download the APK")}. Doorbell plus the Edge tab (Bluetooth LE, sound, animated QR, LAN, relay bridge).`, src("android")],
    ["iOS (Swift)", `Build from source on a Mac: <code>sdk/swift/scripts/build-xcframework.sh</code>, then <code>cd samples/ios && xcodegen</code> and open <code>Doorbell.xcodeproj</code>. TestFlight is pending an Apple Developer account.`, src("ios")],
    ["Flutter", `<code>cd samples/flutter && flutter run</code> on Android or iOS. No web build: the Edge tab needs the native Rust core (<code>subetha_core</code>).`, src("flutter")],
    ["CLI", `<code>subetha pub|sub|tail|cost|lan</code>, and plain <code>curl</code>.`, src("cli")],
    ["Python", `<code>pip install -e sdk/python</code>, then <code>publish.py</code> / <code>subscribe.py</code>.`, src("python")],
    ["Agents (MCP)", `Point an MCP client at <code>${escapeHtml(appUrl)}/mcp</code> with a spend-capped token.`, src("agent-mcp")],
  ];
  return `<h1>Sample apps</h1>
<p>The same doorbell flow on every platform: connect with a token, subscribe to a topic, ring it, and dry-run the cost. The mobile samples add an Edge tab that moves messages between nearby phones with no network. See <a href="${REPO_URL}/blob/main/samples/README.md">samples/README.md</a> for the scripted flow.</p>
<table><tr><th>Platform</th><th>Try it</th><th></th></tr>
${rows.map(([p, how, link]) => `<tr><td>${p}</td><td>${how}</td><td>${link}</td></tr>`).join("\n")}
</table>`;
}

/** @param {string[]} args */
function git(...args) {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function testCounts() {
  if (!testResults || !existsSync(testResults)) return [];
  /** @type {{ name: string; total: number; passed: number; failed: number }[]} */
  const rows = [];
  for (const f of readdirSync(testResults).sort()) {
    const p = join(testResults, f);
    if (!statSync(p).isFile()) continue;
    const text = readFileSync(p, "utf8");
    const name = f.replace(/\.(json|xml|txt)$/, "");
    if (f.endsWith(".json")) {
      try {
        const j = JSON.parse(text);
        if (typeof j.numTotalTests === "number") rows.push({ name, total: j.numTotalTests, passed: j.numPassedTests, failed: j.numFailedTests });
      } catch { /* not a vitest report */ }
    } else if (f.endsWith(".xml")) {
      const m = /<testsuites?[^>]*\btests="(\d+)"[^>]*/.exec(text);
      if (m) {
        const total = Number(m[1]);
        const failed = Number(/failures="(\d+)"/.exec(m[0])?.[1] ?? 0) + Number(/errors="(\d+)"/.exec(m[0])?.[1] ?? 0);
        const skipped = Number(/skipped="(\d+)"/.exec(m[0])?.[1] ?? 0);
        rows.push({ name, total, passed: total - failed - skipped, failed });
      }
    } else if (f.endsWith(".txt")) {
      let passed = 0, failed = 0;
      for (const m of text.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) { passed += Number(m[1]); failed += Number(m[2]); }
      if (passed + failed) rows.push({ name, total: passed + failed, passed, failed });
    }
  }
  return rows;
}

function buildInfo() {
  const sha = process.env.GITHUB_SHA ?? git("rev-parse", "HEAD");
  const version = git("describe", "--tags", "--always") || `0.1.0-dev+${sha.slice(0, 8)}`;
  const date = git("log", "-1", "--format=%cI") || new Date().toISOString();
  const subject = git("log", "-1", "--format=%s");
  /** @param {string} p */
  const json = (p) => JSON.parse(readFileSync(join(repo, p), "utf8"));
  /** @param {string} p */
  const tomlVersion = (p) => /^version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(repo, p), "utf8"))?.[1] ?? "?";
  /** @param {string} p */
  const yamlVersion = (p) => /^version:\s*([^\s#]+)/m.exec(readFileSync(join(repo, p), "utf8"))?.[1] ?? "?";
  /** @param {string} p */
  const gradleVersion = (p) => /^\s*version\s*=\s*"([^"]+)"/m.exec(readFileSync(join(repo, p), "utf8"))?.[1] ?? "?";
  /** @param {string} p */
  const swiftVersion = (p) => /public\s+static\s+let\s+version\s*=\s*"([^"]+)"/.exec(readFileSync(join(repo, p), "utf8"))?.[1] ?? "?";
  /** @type {readonly [string, string, string, string][]} */
  const sdks = [
    ["TypeScript SDK + CLI + web components", "@subetha/sdk", json("sdk/js/package.json").version, "sdk/js"],
    ["Rust core", "subetha-core", tomlVersion("sdk/core/Cargo.toml"), "sdk/core"],
    ["Python SDK", "subetha", tomlVersion("sdk/python/pyproject.toml"), "sdk/python"],
    ["Swift SDK", "SubEtha", swiftVersion("sdk/swift/Sources/SubEtha/SubEtha.swift"), "sdk/swift"],
    ["Kotlin SDK", "us.subetha:subetha", gradleVersion("sdk/kotlin/build.gradle.kts"), "sdk/kotlin"],
    ["Dart / Flutter SDK", "subetha", yamlVersion("sdk/flutter/pubspec.yaml"), "sdk/flutter"],
    ["Flutter native core plugin", "subetha_core", yamlVersion("sdk/flutter_core/pubspec.yaml"), "sdk/flutter_core"],
    ["React Native SDK", "@subetha/react-native", json("sdk/react-native/package.json").version, "sdk/react-native"],
    ["React Native Turbo Module", "@subetha/react-native-core", json("sdk/react-native-core/package.json").version, "sdk/react-native-core"],
    ["Reticulum/LXMF gateway", "subetha-reticulum-gateway", tomlVersion("gateways/reticulum/pyproject.toml"), "gateways/reticulum"],
    ["APNs HTTP/2 relay", "@subetha/apns-relay", json("gateways/apns-relay/package.json").version, "gateways/apns-relay"],
  ];
  const workflows = readdirSync(join(repo, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f)).sort();
  const badges = workflows.map((w) => `<a href="${REPO_URL}/actions/workflows/${w}"><img alt="${w}" src="${REPO_URL}/actions/workflows/${w}/badge.svg"></a>`).join(" ");
  const tests = testCounts();
  const testTable = tests.length
    ? `<table><tr><th>Suite</th><th>Tests</th><th>Passed</th><th>Failed</th></tr>${tests.map((t) => `<tr><td>${escapeHtml(t.name)}</td><td>${t.total}</td><td class="ok">${t.passed}</td><td class="${t.failed ? "bad" : ""}">${t.failed}</td></tr>`).join("")}<tr><th>Total</th><th>${tests.reduce((n, t) => n + t.total, 0)}</th><th>${tests.reduce((n, t) => n + t.passed, 0)}</th><th>${tests.reduce((n, t) => n + t.failed, 0)}</th></tr></table>`
    : `<p class="muted">Test counts weren't collected for this build.</p>`;
  const changelogPath = join(repo, "CHANGELOG.md");
  const changelogHtml = existsSync(changelogPath)
    ? /** @type {string} */ (makeMarked().parse(readFileSync(changelogPath, "utf8").replace(/^#\s+Changelog\s*\n+/i, "")))
    : `<p class="muted">No changelog found.</p>`;
  const sdkManifestPath = join(publicDir, "sdk/manifest.json");
  const sdkManifest = existsSync(sdkManifestPath) ? JSON.parse(readFileSync(sdkManifestPath, "utf8")) : null;
  const latestSdk = sdkManifest?.versions?.[sdkManifest.latest]?.sdk;
  const sdkLink = latestSdk
    ? `<a href="${appUrl}${latestSdk.path}"><code>${escapeHtml(latestSdk.path)}</code></a> (<code>integrity="${escapeHtml(latestSdk.integrity)}"</code>, <a href="${appUrl}/sdk/manifest.json">manifest</a>)`
    : `<a href="${appUrl}/sdk.js">sdk.js</a> drop-in web components`;
  return `<h1>Build info</h1>
<table>
<tr><th>Version</th><td><code>${escapeHtml(version)}</code></td></tr>
<tr><th>Commit</th><td><a href="${REPO_URL}/commit/${sha}"><code>${sha.slice(0, 12)}</code></a> ${escapeHtml(subject)}</td></tr>
<tr><th>Committed</th><td>${escapeHtml(date)}</td></tr>
<tr><th>Built</th><td>${new Date().toISOString()}${process.env.GITHUB_RUN_ID ? ` · <a href="${REPO_URL}/actions/runs/${process.env.GITHUB_RUN_ID}">run ${process.env.GITHUB_RUN_ID}</a>` : ""}</td></tr>
</table>
<h2>CI</h2>
<p>${badges}</p>
<h2>Tests</h2>
${testTable}
<h2>SDKs and packages</h2>
<table><tr><th>Package</th><th>Name</th><th>Version</th><th>Links</th></tr>
${sdks.map(([what, name, v, dir]) => `<tr><td>${what}</td><td><code>${name}</code></td><td>${escapeHtml(v)}</td><td><a href="${REPO_URL}/tree/main/${dir}">source</a></td></tr>`).join("\n")}
</table>
<h2>Changelog</h2>
${changelogHtml}
<h2>Links</h2>
<ul>
<li><a href="docs/">Docs</a> (this build) · <a href="openapi.yaml">openapi.yaml</a> · <a href="llms.txt">llms.txt</a></li>
${hasChatDemo() ? `<li><a href="chat-demo/">Chat demo</a>: SubEtha Chat with sample data and scripted agents, in the page</li>
` : ""}<li><a href="samples/">Sample apps</a>: the live web sample, the Expo web build, Android APKs, and build instructions</li>
<li><a href="pricing-report.html">Pricing invariant report</a>: every SKU's cost, price, and margin at every tier</li>
<li><a href="status/">Relay status</a> (polls ${appUrl}/v1/status from this page)</li>
<li><a href="${appUrl}/console/">Live web console</a> (runs against production) · ${sdkLink}</li>
<li><a href="${REPO_URL}/blob/main/PLAN.md">Project plan</a> · <a href="${REPO_URL}/blob/main/CHANGELOG.md">Changelog</a> · <a href="docs/legal/terms.html">Legal</a></li>
</ul>`;
}

console.log(`built ${docs.length} docs pages, llms.txt, llms-full.txt, llms-docs.txt, openapi.yaml, openapi.json, tools/tools.js, tools/jsqr.js${pages ? ", build-info.html, pricing-report.html, samples/" : ""}, ${docsIndex.pages.size} reference and concept pages, ${docsIndex.files.size} manifest and search index files → ${relative(process.cwd(), out) || "."} (base ${base})`);
