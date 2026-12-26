// Conformance fixture resources, prompts and completion.
import { McpError, MCP_ERRORS, resourceNotFound } from "../../sdk/js/src/mcp/server.ts";
import { askForm, needInput, rawAnswer, TINY_PNG_B64 } from "./inputs.mjs";

/** resources/read for the static and templated fixture resources. @param {Record<string, unknown>} p @param {import("../../sdk/js/src/mcp/server.ts").McpContext} ctx */
export function readResource(p, ctx) {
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
}

/** prompts/get for the fixture prompts. @param {Record<string, unknown>} p */
export function getPrompt(p) {
  const name = String(p.name ?? "");
  const args = /** @type {Record<string, unknown>} */ (p.arguments && typeof p.arguments === "object" ? p.arguments : {});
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
}

/** completion/complete over a fixed word list. @param {Record<string, unknown>} p */
export function complete(p) {
  const arg = /** @type {{ value?: unknown }} */ (p.argument && typeof p.argument === "object" ? p.argument : {});
  const prefix = String(arg.value ?? "").toLowerCase();
  const candidates = ["paris", "park", "party", "alpha", "beta"].filter((v) => v.startsWith(prefix));
  return { completion: { values: candidates, total: candidates.length, hasMore: false } };
}
