// Conformance fixture tools that answer at once: content types, errors, progress, capabilities.
import { McpError, MCP_ERRORS } from "../../sdk/js/src/mcp/server.ts";
import { TINY_PNG_B64, TINY_WAV_B64 } from "./inputs.mjs";

/** Handlers by tool name; each takes (params, ctx) like a tools/call method. @type {Record<string, import("../../sdk/js/src/mcp/server.ts").McpMethod>} */
export const contentTools = {
  test_simple_text: async (p, ctx) => {
    return { content: [{ type: "text", text: "This is a simple text response for testing." }], isError: false };
  },
  test_image_content: async (p, ctx) => {
    return { content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], isError: false };
  },
  test_audio_content: async (p, ctx) => {
    return { content: [{ type: "audio", data: TINY_WAV_B64, mimeType: "audio/wav" }], isError: false };
  },
  test_embedded_resource: async (p, ctx) => {
    return {
      content: [{
        type: "resource",
        resource: { uri: "test://embedded-resource", mimeType: "text/plain", text: "This is an embedded resource content." },
      }],
      isError: false,
    };
  },
  test_multiple_content_types: async (p, ctx) => {
    return {
      content: [
        { type: "text", text: "Multiple content types test:" },
        { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
        { type: "resource", resource: { uri: "test://mixed-content-resource", mimeType: "application/json", text: JSON.stringify({ test: "data", value: 123 }) } },
      ],
      isError: false,
    };
  },
  test_error_handling: async (p, ctx) => {
    return { content: [{ type: "text", text: "Error: intentional test error" }], isError: true };
  },
  test_tool_with_progress: async (p, ctx) => {
    ctx.notifyProgress?.(0, 100, "Starting");
    ctx.notifyProgress?.(50, 100, "Halfway");
    ctx.notifyProgress?.(100, 100, "Done");
    return { content: [{ type: "text", text: "Progress completed." }], isError: false };
  },
  test_missing_capability: async (p, ctx) => {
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
  },
  test_logging_tool: async (p, ctx) => {
    return { content: [{ type: "text", text: "Logging tool completed." }], isError: false };
  },
  json_schema_2020_12_tool: async (p, ctx) => {
    return { content: [{ type: "text", text: JSON.stringify(p.arguments ?? {}) }], isError: false };
  },
};
