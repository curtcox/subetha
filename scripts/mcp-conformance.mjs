#!/usr/bin/env node
// Official MCP 2026-07-28 conformance harness for SubEtha's shared MCP protocol layer
// (sdk/js/src/mcp/server.ts, MCP_PLAN.md item 4, ^mcp-conformance-harness).
//
// Starts a localhost Streamable HTTP server backed by handleMcp() with the conformance
// fixture tools/resources/prompts, then runs @modelcontextprotocol/conformance against it.
//
// Usage:
//   node scripts/mcp-conformance.mjs [--scenario <name>] [--spec-version 2026-07-28]
//     [--conformance-pkg @modelcontextprotocol/conformance@0.2.0] [--offline]
//     [--serve-only] [--port 0]
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  elicitationModes,
  handleMcp,
  inputRequired,
  inputResponse,
  isLocalhostRequest,
  McpError,
  MCP_ERRORS,
  openRequestState,
  parseErrorAnswer,
  resourceNotFound,
  sealRequestState,
  SUBETHA_MCP_VERSION,
} from "../sdk/js/src/mcp/server.ts";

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

// 1x1 transparent PNG and tiny silent WAV payloads for image/audio fixture tools.
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_WAV_B64 = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
const STATE_SECRET = "subetha-conformance-fixture-secret";

// SEP-2322 input requests other than elicitation (sampling, roots) for the fixture tools below.
// @subetha/sdk/mcp's inputRequired() builds elicitation only, as SubEtha asks nothing else of a
// client; these fixtures build the results by hand.
const askForm = (message, properties, required) => ({
  method: "elicitation/create",
  params: { mode: "form", message, requestedSchema: { type: "object", properties, required } },
});
const askSampling = (text, maxTokens) => ({
  method: "sampling/createMessage",
  params: { messages: [{ role: "user", content: { type: "text", text } }], maxTokens },
});
const askRoots = () => ({ method: "roots/list", params: {} });

/** An input_required result; `requestState` is optional for an ephemeral (stateless) ask. */
function needInput(inputRequests, requestState) {
  return { resultType: "input_required", inputRequests, ...(requestState === undefined ? {} : { requestState }) };
}

/** The client's raw answer to input request `key` (any method), or undefined. */
function rawAnswer(params, key) {
  const r = params.inputResponses && typeof params.inputResponses === "object" ? params.inputResponses[key] : undefined;
  return r && typeof r === "object" && !Array.isArray(r) ? r : undefined;
}

/** The text of a sampling/createMessage answer. */
function sampledText(answer) {
  const c = answer?.content;
  const parts = Array.isArray(c) ? c : c ? [c] : [];
  return parts.filter((x) => x?.type === "text").map((x) => String(x.text)).join(" ");
}

/** The URIs of a roots/list answer. */
const rootUris = (answer) => (Array.isArray(answer?.roots) ? answer.roots.map((r) => String(r?.uri)) : []);

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) {
      out[a.slice(2)] = argv[i + 1];
      i++;
    } else {
      out[a.slice(2)] = "1";
    }
  }
  return out;
}

/** Builds a conformance fixture McpServerDefinition on top of @subetha/sdk/mcp. */
export function createConformanceDefinition() {
  const tools = [
    {
      name: "test_simple_text",
      description: "Returns simple text content for conformance testing.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_image_content",
      description: "Returns a base64-encoded PNG image.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_audio_content",
      description: "Returns a base64-encoded WAV audio clip.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_embedded_resource",
      description: "Returns an embedded text resource.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_multiple_content_types",
      description: "Returns mixed text, image, and embedded resource content.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_error_handling",
      description: "Returns a tool execution error (isError: true).",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_tool_with_progress",
      description: "Emits notifications/progress updates when _meta.progressToken is set.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_missing_capability",
      description: "Requires client sampling capability; returns -32021 when undeclared.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_logging_tool",
      description: "Diagnostic logging tool; emits no log notifications without _meta.logLevel.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_streaming_elicitation",
      description: "Exercises MRTR input_required elicitation without independent stream requests.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_elicitation",
      description: "Exercises basic SEP-2322 InputRequiredResult elicitation flow.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_request_state",
      description: "Exercises SEP-2322 sealed requestState round-trip validation.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_tampered_state",
      description: "Exercises SEP-2322 rejection of tampered HMAC-sealed requestState.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_sampling",
      description: "Exercises SEP-2322 InputRequiredResult with a sampling/createMessage input request.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_list_roots",
      description: "Exercises SEP-2322 InputRequiredResult with a roots/list input request.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_multiple_inputs",
      description: "Exercises SEP-2322 elicitation, sampling and roots/list input requests in one result.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_multi_round",
      description: "Exercises a three-round SEP-2322 flow with a requestState that changes every round.",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "test_input_required_result_capabilities",
      description: "Asks only for input the client declared it can give (SEP-2322).",
      inputSchema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: {} },
    },
    {
      name: "json_schema_2020_12_tool",
      description: "Tests JSON Schema 2020-12 keywords ($defs, $anchor, allOf/anyOf, if/then/else, additionalProperties).",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        $defs: {
          address: {
            $anchor: "addressDef",
            type: "object",
            properties: { street: { type: "string" }, city: { type: "string" } },
          },
        },
        properties: {
          name: { type: "string" },
          address: { $ref: "#/$defs/address" },
          contactMethod: { type: "string", enum: ["phone", "email"] },
          phone: { type: "string" },
          email: { type: "string" },
        },
        allOf: [{ anyOf: [{ required: ["phone"] }, { required: ["email"] }] }],
        if: { properties: { contactMethod: { const: "phone" } }, required: ["contactMethod"] },
        then: { required: ["phone"] },
        else: { required: ["email"] },
        additionalProperties: false,
      },
    },
  ];

  const resources = [
    { uri: "test://static-text", name: "Static Text", description: "A static plain-text resource", mimeType: "text/plain" },
    { uri: "test://static-binary", name: "Static Binary", description: "A static binary PNG resource", mimeType: "image/png" },
  ];

  const resourceTemplates = [
    { uriTemplate: "test://template/{id}/data", name: "Template Resource", description: "Parameterized test resource", mimeType: "application/json" },
  ];

  const prompts = [
    { name: "test_simple_prompt", description: "A simple prompt without arguments." },
    {
      name: "test_prompt_with_arguments",
      description: "A prompt taking two arguments.",
      arguments: [
        { name: "arg1", description: "First argument", required: true },
        { name: "arg2", description: "Second argument", required: true },
      ],
    },
    {
      name: "test_prompt_with_embedded_resource",
      description: "A prompt that embeds a resource.",
      arguments: [{ name: "resourceUri", description: "URI of resource to embed", required: true }],
    },
    { name: "test_prompt_with_image", description: "A prompt containing image content." },
    { name: "test_input_required_result_prompt", description: "A prompt that asks the person for context first (SEP-2322)." },
  ];

  return {
    serverInfo: {
      name: "subetha-conformance",
      title: "SubEtha MCP Conformance Server",
      version: SUBETHA_MCP_VERSION,
      websiteUrl: "https://subetha.us",
    },
    capabilities: {
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
      completions: {},
    },
    instructions: "SubEtha MCP 2026-07-28 conformance fixture server backed by @subetha/sdk/mcp.",
    cache: {
      "server/discover": { ttlMs: 300_000, cacheScope: "public" },
      "tools/list": { ttlMs: 60_000, cacheScope: "public" },
      "resources/list": { ttlMs: 60_000, cacheScope: "public" },
      "resources/templates/list": { ttlMs: 300_000, cacheScope: "public" },
      "resources/read": { ttlMs: 60_000, cacheScope: "public" },
      "prompts/list": { ttlMs: 300_000, cacheScope: "public" },
    },
    methods: {
      "tools/list": () => ({ tools }),
      "tools/call": async (p, ctx) => {
        const name = String(p.name ?? "");
        switch (name) {
          case "test_simple_text":
            return { content: [{ type: "text", text: "This is a simple text response for testing." }], isError: false };
          case "test_image_content":
            return { content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], isError: false };
          case "test_audio_content":
            return { content: [{ type: "audio", data: TINY_WAV_B64, mimeType: "audio/wav" }], isError: false };
          case "test_embedded_resource":
            return {
              content: [{
                type: "resource",
                resource: { uri: "test://embedded-resource", mimeType: "text/plain", text: "This is an embedded resource content." },
              }],
              isError: false,
            };
          case "test_multiple_content_types":
            return {
              content: [
                { type: "text", text: "Multiple content types test:" },
                { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
                { type: "resource", resource: { uri: "test://mixed-content-resource", mimeType: "application/json", text: JSON.stringify({ test: "data", value: 123 }) } },
              ],
              isError: false,
            };
          case "test_error_handling":
            return { content: [{ type: "text", text: "Error: intentional test error" }], isError: true };
          case "test_tool_with_progress":
            ctx.notifyProgress?.(0, 100, "Starting");
            ctx.notifyProgress?.(50, 100, "Halfway");
            ctx.notifyProgress?.(100, 100, "Done");
            return { content: [{ type: "text", text: "Progress completed." }], isError: false };
          case "test_missing_capability": {
            const caps = ctx.clientCapabilities;
            if (!caps || typeof caps !== "object" || !("sampling" in caps)) {
              throw new McpError(
                MCP_ERRORS.missingClientCapability,
                "Client must declare the sampling capability",
                { requiredCapabilities: { sampling: {} } },
                400,
              );
            }
            return { content: [{ type: "text", text: "Sampling capability present." }], isError: false };
          }
          case "test_logging_tool":
            return { content: [{ type: "text", text: "Logging tool completed." }], isError: false };
          case "test_streaming_elicitation": {
            const modes = elicitationModes(ctx);
            if (!modes.form) {
              throw new McpError(
                MCP_ERRORS.missingClientCapability,
                "Client must declare elicitation capability",
                { requiredCapabilities: { elicitation: { form: {} } } },
                400,
              );
            }
            const binding = { method: ctx.method, params: p, principal: "conformance" };
            const prior = await openRequestState(STATE_SECRET, p.requestState, binding);
            if (!prior) {
              const st = await sealRequestState(STATE_SECRET, binding, { step: 1 });
              return inputRequired({
                confirm: {
                  mode: "form",
                  message: "Please confirm",
                  requestedSchema: {
                    type: "object",
                    properties: { confirm: { type: "boolean", title: "Confirm", default: true } },
                    required: ["confirm"],
                  },
                },
              }, st);
            }
            const ans = inputResponse(p, "confirm");
            return { content: [{ type: "text", text: `Elicitation result: ${ans?.action ?? "none"}` }], isError: false };
          }
          case "test_input_required_result_elicitation": {
            const ans = inputResponse(p, "user_name");
            if (!ans) {
              const binding = { method: ctx.method, params: p, principal: "conformance" };
              const st = await sealRequestState(STATE_SECRET, binding, { step: "name" });
              return inputRequired({
                user_name: {
                  mode: "form",
                  message: "What is your name?",
                  requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
                },
              }, st);
            }
            const userName = String(ans.content?.name ?? "world");
            return { content: [{ type: "text", text: `Hello, ${userName}!` }], isError: false };
          }
          case "test_input_required_result_request_state": {
            const binding = { method: ctx.method, params: p, principal: "conformance" };
            const prior = await openRequestState(STATE_SECRET, p.requestState, binding);
            const ans = inputResponse(p, "confirm");
            if (!prior || !ans) {
              const st = await sealRequestState(STATE_SECRET, binding, { verified: true });
              return inputRequired({
                confirm: {
                  mode: "form",
                  message: "Please confirm",
                  requestedSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
                },
              }, st);
            }
            return { content: [{ type: "text", text: "state-ok" }], isError: false };
          }
          case "test_input_required_result_tampered_state": {
            const binding = { method: ctx.method, params: p, principal: "conformance" };
            if (p.requestState !== undefined) {
              const prior = await openRequestState(STATE_SECRET, p.requestState, binding);
              if (!prior) {
                throw new McpError(MCP_ERRORS.invalidParams, "Invalid or tampered requestState", undefined, 400);
              }
              return { content: [{ type: "text", text: "state-ok" }], isError: false };
            }
            const st = await sealRequestState(STATE_SECRET, binding, { step: "tamper-check" });
            return inputRequired({
              confirm: {
                mode: "form",
                message: "Please confirm",
                requestedSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
              },
            }, st);
          }
          case "test_input_required_result_sampling": {
            const ans = rawAnswer(p, "capital_question");
            if (!ans) return needInput({ capital_question: askSampling("What is the capital of France?", 100) });
            return { content: [{ type: "text", text: `Sampling result: ${sampledText(ans)}` }], isError: false };
          }
          case "test_input_required_result_list_roots": {
            const ans = rawAnswer(p, "client_roots");
            if (!ans) return needInput({ client_roots: askRoots() });
            const uris = rootUris(ans);
            return { content: [{ type: "text", text: `Client roots (${uris.length}): ${uris.join(", ")}` }], isError: false };
          }
          case "test_input_required_result_multiple_inputs": {
            const binding = { method: ctx.method, params: p, principal: "conformance" };
            const prior = await openRequestState(STATE_SECRET, p.requestState, binding);
            const keys = ["user_name", "greeting", "client_roots"];
            if (!prior || !keys.every((k) => rawAnswer(p, k))) {
              const st = await sealRequestState(STATE_SECRET, binding, { step: "all" });
              return needInput({
                user_name: askForm("What is your name?", { name: { type: "string" } }, ["name"]),
                greeting: askSampling("Generate a greeting", 50),
                client_roots: askRoots(),
              }, st);
            }
            const userName = String(rawAnswer(p, "user_name").content?.name ?? "world");
            const greeting = sampledText(rawAnswer(p, "greeting"));
            const roots = rootUris(rawAnswer(p, "client_roots"));
            return { content: [{ type: "text", text: `${greeting} ${userName} (${roots.length} roots)` }], isError: false };
          }
          case "test_input_required_result_multi_round": {
            const binding = { method: ctx.method, params: p, principal: "conformance" };
            const prior = await openRequestState(STATE_SECRET, p.requestState, binding);
            const step1 = rawAnswer(p, "step1");
            const step2 = rawAnswer(p, "step2");
            if (prior?.round === 2 && step2) {
              return { content: [{ type: "text", text: `${prior.name} likes ${String(step2.content?.color ?? "no colour")}.` }], isError: false };
            }
            if (prior?.round === 1 && step1) {
              const st = await sealRequestState(STATE_SECRET, binding, { round: 2, name: String(step1.content?.name ?? "someone") });
              return needInput({ step2: askForm("Step 2: What is your favorite color?", { color: { type: "string" } }, ["color"]) }, st);
            }
            const st = await sealRequestState(STATE_SECRET, binding, { round: 1 });
            return needInput({ step1: askForm("Step 1: What is your name?", { name: { type: "string" } }, ["name"]) }, st);
          }
          case "test_input_required_result_capabilities": {
            const caps = ctx.clientCapabilities ?? {};
            const answered = ["sampling", "elicitation", "roots"].some((k) => rawAnswer(p, k));
            if (answered) return { content: [{ type: "text", text: "Input received." }], isError: false };
            const asks = {};
            if (caps.sampling) asks.sampling = askSampling("Summarize this request.", 50);
            if (elicitationModes(ctx).form) asks.elicitation = askForm("Anything to add?", { note: { type: "string" } }, []);
            if (caps.roots) asks.roots = askRoots();
            if (!Object.keys(asks).length) return { content: [{ type: "text", text: "The client declared nothing to ask for." }], isError: false };
            return needInput(asks);
          }
          case "json_schema_2020_12_tool":
            return { content: [{ type: "text", text: JSON.stringify(p.arguments ?? {}) }], isError: false };
          default:
            throw new McpError(MCP_ERRORS.invalidParams, `Unknown tool: ${name}`, undefined, 400);
        }
      },
      "resources/list": () => ({ resources }),
      "resources/templates/list": () => ({ resourceTemplates }),
      "resources/read": (p, ctx) => {
        const uri = String(p.uri ?? "");
        if (uri === "test://static-text") {
          return { contents: [{ uri, mimeType: "text/plain", text: "This is the content of the static text resource." }] };
        }
        if (uri === "test://static-binary") {
          return { contents: [{ uri, mimeType: "image/png", blob: TINY_PNG_B64 }] };
        }
        const m = /^test:\/\/template\/([^/]+)\/data$/.exec(uri);
        if (m) {
          return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify({ id: m[1], templateTest: true, data: `Data for ID: ${m[1]}` }) }] };
        }
        throw resourceNotFound(ctx, uri);
      },
      "prompts/list": () => ({ prompts }),
      "prompts/get": (p) => {
        const name = String(p.name ?? "");
        const args = (p.arguments && typeof p.arguments === "object" ? p.arguments : {}) ;
        switch (name) {
          case "test_simple_prompt":
            return { description: "Simple prompt", messages: [{ role: "user", content: { type: "text", text: "This is a simple prompt for testing." } }] };
          case "test_prompt_with_arguments":
            return {
              description: "Prompt with arguments",
              messages: [{ role: "user", content: { type: "text", text: `Prompt with arg1='${String(args.arg1 ?? "")}' and arg2='${String(args.arg2 ?? "")}'.` } }],
            };
          case "test_prompt_with_embedded_resource": {
            const uri = String(args.resourceUri ?? "test://static-text");
            return {
              description: "Prompt with embedded resource",
              messages: [
                { role: "user", content: { type: "resource", resource: { uri, mimeType: "text/plain", text: `Embedded resource content for ${uri}.` } } },
                { role: "user", content: { type: "text", text: "Please process the embedded resource above." } },
              ],
            };
          }
          case "test_input_required_result_prompt": {
            const ans = rawAnswer(p, "user_context");
            if (!ans) return needInput({ user_context: askForm("What context should the prompt use?", { context: { type: "string" } }, ["context"]) });
            const context = String(ans.content?.context ?? "");
            return {
              description: "Prompt built from elicited context",
              messages: [{ role: "user", content: { type: "text", text: `Use this context: ${context}` } }],
            };
          }
          case "test_prompt_with_image":
            return {
              description: "Prompt with image",
              messages: [
                { role: "user", content: { type: "image", data: TINY_PNG_B64, mimeType: "image/png" } },
                { role: "user", content: { type: "text", text: "Please analyze the image above." } },
              ],
            };
          default:
            throw new McpError(MCP_ERRORS.invalidParams, `Unknown prompt: ${name}`, undefined, 400);
        }
      },
      "completion/complete": (p) => {
        const arg = p.argument && typeof p.argument === "object" ? p.argument : {};
        const prefix = String(arg.value ?? "").toLowerCase();
        const candidates = ["paris", "park", "party", "alpha", "beta"].filter((v) => v.startsWith(prefix));
        return { completion: { values: candidates, total: candidates.length, hasMore: false } };
      },
    },
  };
}

/** Handles one HTTP request to the conformance server (usable in-process or via node:http). */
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
  await new Promise((ok) => server.listen(port, "127.0.0.1", ok));
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/mcp`,
    close: () => new Promise((ok) => server.close(() => ok())),
  };
}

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

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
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
      offline: args.offline === "1" || args.offline === "true",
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
