// Conformance fixture tools that return input_required (SEP-2322): elicitation, sampling,
// roots, sealed requestState and multiple rounds.
import { elicitationModes, inputRequired, inputResponse, McpError, MCP_ERRORS, openRequestState, sealRequestState } from "../../sdk/js/src/mcp/server.ts";
import { askForm, askRoots, askSampling, needInput, rawAnswer, rootUris, sampledText, STATE_SECRET } from "./inputs.mjs";

/** Handlers by tool name; each takes (params, ctx) like a tools/call method. @type {Record<string, import("../../sdk/js/src/mcp/server.ts").McpMethod>} */
export const inputTools = {
  test_streaming_elicitation: async (p, ctx) => {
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
  },
  test_input_required_result_elicitation: async (p, ctx) => {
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
  },
  test_input_required_result_request_state: async (p, ctx) => {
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
  },
  test_input_required_result_tampered_state: async (p, ctx) => {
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
  },
  test_input_required_result_sampling: async (p, ctx) => {
    const ans = rawAnswer(p, "capital_question");
    if (!ans) return needInput({ capital_question: askSampling("What is the capital of France?", 100) });
    return { content: [{ type: "text", text: `Sampling result: ${sampledText(ans)}` }], isError: false };
  },
  test_input_required_result_list_roots: async (p, ctx) => {
    const ans = rawAnswer(p, "client_roots");
    if (!ans) return needInput({ client_roots: askRoots() });
    const uris = rootUris(ans);
    return { content: [{ type: "text", text: `Client roots (${uris.length}): ${uris.join(", ")}` }], isError: false };
  },
  test_input_required_result_multiple_inputs: async (p, ctx) => {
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
    const userName = String(rawAnswer(p, "user_name")?.content?.name ?? "world");
    const greeting = sampledText(rawAnswer(p, "greeting"));
    const roots = rootUris(rawAnswer(p, "client_roots"));
    return { content: [{ type: "text", text: `${greeting} ${userName} (${roots.length} roots)` }], isError: false };
  },
  test_input_required_result_multi_round: async (p, ctx) => {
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
  },
  test_input_required_result_capabilities: async (p, ctx) => {
    const caps = ctx.clientCapabilities ?? {};
    const answered = ["sampling", "elicitation", "roots"].some((k) => rawAnswer(p, k));
    if (answered) return { content: [{ type: "text", text: "Input received." }], isError: false };
    /** @type {Record<string, import("./inputs.mjs").InputRequest>} */
    const asks = {};
    if (caps.sampling) asks.sampling = askSampling("Summarize this request.", 50);
    if (elicitationModes(ctx).form) asks.elicitation = askForm("Anything to add?", { note: { type: "string" } }, []);
    if (caps.roots) asks.roots = askRoots();
    if (!Object.keys(asks).length) return { content: [{ type: "text", text: "The client declared nothing to ask for." }], isError: false };
    return needInput(asks);
  },
};
