#!/usr/bin/env node
// Official MCP 2026-07-28 conformance harness for SubEtha's shared MCP protocol layer
// (sdk/js/src/mcp/server.ts, MCP_PLAN.md item 4, ^mcp-conformance-harness).
//
// Starts a localhost Streamable HTTP server backed by handleMcp() with the conformance
// fixture tools/resources/prompts (scripts/mcp-conformance/), then runs @modelcontextprotocol/conformance against it.
//
// Usage:
//   node scripts/mcp-conformance.mjs [--scenario <name>] [--spec-version 2026-07-28]
//     [--conformance-pkg @modelcontextprotocol/conformance@0.2.0] [--offline]
//     [--serve-only] [--port 0]
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import {
  handleMcp,
  isLocalhostRequest,
  parseErrorAnswer,
} from "../sdk/js/src/mcp/server.ts";
import { isMain, isOn, parseArgs } from "./lib/cli.mjs";
import { createConformanceDefinition } from "./mcp-conformance/definition.mjs";

export { createConformanceDefinition };

export const DEFAULT_CONFORMANCE_PKG = "@modelcontextprotocol/conformance@0.2.0";
export const DEFAULT_SPEC_VERSION = "2026-07-28";

/**
 * Curated MCP 2026-07-28 server conformance scenarios exercising SubEtha's shared
 * stateless MCP protocol layer (sdk/js/src/mcp/server.ts).
 */
export const DEFAULT_SCENARIOS = [
  "server-stateless",
  "tools-list",
  "tools-call-simple-text",
  "tools-call-image",
  "tools-call-audio",
  "tools-call-embedded-resource",
  "tools-call-mixed-content",
  "tools-call-error",
  "tools-call-with-progress",
  "server-sse-multiple-streams",
  "resources-list",
  "resources-read-text",
  "resources-read-binary",
  "resources-templates-read",
  "sep-2164-resource-not-found",
  "prompts-list",
  "prompts-get-simple",
  "prompts-get-with-args",
  "prompts-get-embedded-resource",
  "prompts-get-with-image",
  "completion-complete",
  "caching",
  "http-header-validation",
  "dns-rebinding-protection",
  "json-schema-2020-12",
  "input-required-result-basic-elicitation",
  "input-required-result-basic-sampling",
  "input-required-result-basic-list-roots",
  "input-required-result-request-state",
  "input-required-result-multiple-input-requests",
  "input-required-result-multi-round",
  "input-required-result-non-tool-request",
  "input-required-result-capability-check",
  "input-required-result-tampered-state",
  "input-required-result-result-type",
  "input-required-result-missing-input-response",
  "input-required-result-unsupported-methods",
  "input-required-result-ignore-extra-params",
  "input-required-result-validate-input",
];

/**
 * @typedef {{ pkg: string, specVersion: string, offline: boolean }} RunOptions
 * @typedef {{ scenario: string, ok: boolean, code: number, output: string }} ScenarioResult
 * @typedef {{ status: number, headers: Record<string, string>, body: string }} HttpAnswer
 */

/**
 * Handles one HTTP request to the conformance server (usable in-process or via node:http).
 * @param {import("../sdk/js/src/mcp/server.ts").McpServerDefinition} def
 * @param {string} method
 * @param {Headers} headers
 * @param {string} rawBody
 * @returns {Promise<HttpAnswer>}
 */
export async function handleConformanceHttpRequest(def, method, headers, rawBody) {
  if (!isLocalhostRequest(headers)) {
    return { status: 403, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "forbidden_host_or_origin" }) };
  }
  if (method !== "POST") {
    return { status: 405, headers: { allow: "POST" }, body: "" };
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    const ans = parseErrorAnswer();
    return { status: ans.status, headers: { "content-type": "application/json" }, body: JSON.stringify(ans.body) };
  }
  const wantsSse = (headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");
  const rawPt = !Array.isArray(body) && body && typeof body === "object" && body.method === "tools/call"
    ? body.params?._meta?.progressToken
    : undefined;
  const hasProgressToken = typeof rawPt === "string" || (typeof rawPt === "number" && Number.isFinite(rawPt));
  if (wantsSse && hasProgressToken) {
    /** @type {string[]} */
    const events = [];
    const answer = await handleMcp(def, body, headers, {
      onNotification: (n) => events.push(`event: message\ndata: ${JSON.stringify(n)}\n\n`),
    });
    if (answer.body !== null) events.push(`event: message\ndata: ${JSON.stringify(answer.body)}\n\n`);
    return {
      status: answer.status,
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
      body: events.join(""),
    };
  }
  const answer = await handleMcp(def, body, headers);
  if (answer.body === null) return { status: answer.status, headers: {}, body: "" };
  return { status: answer.status, headers: { "content-type": "application/json" }, body: JSON.stringify(answer.body) };
}

/** Starts a localhost HTTP server on 127.0.0.1:<port> exposing POST /mcp. */
export async function startConformanceServer({ port = 0, def = createConformanceDefinition() } = {}) {
  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(", "));
      else if (v !== undefined) headers.set(k, v);
    }
    const out = await handleConformanceHttpRequest(def, req.method ?? "GET", headers, rawBody);
    res.writeHead(out.status, out.headers).end(out.body);
  });
  await /** @type {Promise<void>} */ (new Promise((ok) => { server.listen(port, "127.0.0.1", ok); }));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    /** @returns {Promise<void>} */
    close: () => new Promise((ok) => { server.close(() => ok()); }),
  };
}

/** @param {RunOptions & { url: string, scenario: string }} run @returns {Promise<ScenarioResult>} */
function runScenario({ pkg, url, scenario, specVersion, offline }) {
  return new Promise((done) => {
    const args = [
      ...(offline ? ["--offline"] : ["-y"]),
      pkg,
      "server",
      "--url", url,
      "--scenario", scenario,
      "--spec-version", specVersion,
      "--force",
    ];
    const child = spawn("npx", args, { env: process.env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => done({ scenario, ok: code === 0, code: code ?? 1, output: (stdout + stderr).trim() }));
  });
}

export async function runConformanceSuite({
  scenarios = DEFAULT_SCENARIOS,
  pkg = process.env.MCP_CONFORMANCE_PKG || DEFAULT_CONFORMANCE_PKG,
  specVersion = DEFAULT_SPEC_VERSION,
  offline = false,
  port = 0,
} = {}) {
  const srv = await startConformanceServer({ port });
  /** @type {ScenarioResult[]} */
  const results = [];
  try {
    for (const scenario of scenarios) {
      results.push(await runScenario({ pkg, url: srv.url, scenario, specVersion, offline }));
    }
  } finally {
    await srv.close();
  }
  return {
    pkg,
    specVersion,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    total: results.length,
    results,
  };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args["serve-only"]) {
    const srv = await startConformanceServer({ port: Number(args.port ?? 0) });
    console.log(srv.url);
  } else {
    const scenarios = args.scenario ? args.scenario.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_SCENARIOS;
    const summary = await runConformanceSuite({
      scenarios,
      pkg: args["conformance-pkg"] || process.env.MCP_CONFORMANCE_PKG || DEFAULT_CONFORMANCE_PKG,
      specVersion: args["spec-version"] || DEFAULT_SPEC_VERSION,
      offline: isOn(args.offline),
      port: Number(args.port ?? 0),
    });
    for (const r of summary.results) {
      console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.scenario}`);
      if (!r.ok || args.verbose) console.log(r.output + "\n");
    }
    console.log(`\nMCP ${summary.specVersion} conformance (${summary.pkg}): ${summary.passed}/${summary.total} scenarios passed.`);
    if (summary.failed > 0) process.exit(1);
  }
}
