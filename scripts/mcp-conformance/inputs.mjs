// Fixture payloads and SEP-2322 input-request helpers for the conformance fixture server.

// 1x1 transparent PNG and tiny silent WAV payloads for image/audio fixture tools.
export const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const TINY_WAV_B64 = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
export const STATE_SECRET = "subetha-conformance-fixture-secret";

// SEP-2322 input requests other than elicitation (sampling, roots) for the fixture tools below.
// @subetha/sdk/mcp's inputRequired() builds elicitation only, as SubEtha asks nothing else of a
// client; these fixtures build the results by hand.
/**
 * @typedef {{ method: string, params: Record<string, unknown> }} InputRequest
 * @typedef {{ content?: any, roots?: unknown }} RawAnswer what a client answered; its fields are unchecked
 */

/** @param {string} message @param {Record<string, { type: string }>} properties @param {string[]} required */
export const askForm = (message, properties, required) => ({
  method: "elicitation/create",
  params: { mode: "form", message, requestedSchema: { type: "object", properties, required } },
});
/** @param {string} text @param {number} maxTokens */
export const askSampling = (text, maxTokens) => ({
  method: "sampling/createMessage",
  params: { messages: [{ role: "user", content: { type: "text", text } }], maxTokens },
});
export const askRoots = () => ({ method: "roots/list", params: {} });

/** An input_required result; `requestState` is optional for an ephemeral (stateless) ask. @param {Record<string, InputRequest>} inputRequests @param {string} [requestState] */
export function needInput(inputRequests, requestState) {
  return { resultType: "input_required", inputRequests, ...(requestState === undefined ? {} : { requestState }) };
}

/** The client's raw answer to input request `key` (any method), or undefined. @param {Record<string, unknown>} params @param {string} key @returns {RawAnswer | undefined} */
export function rawAnswer(params, key) {
  const r = params.inputResponses && typeof params.inputResponses === "object" ? /** @type {Record<string, unknown>} */ (params.inputResponses)[key] : undefined;
  return r && typeof r === "object" && !Array.isArray(r) ? r : undefined;
}

/** The text of a sampling/createMessage answer. @param {RawAnswer | undefined} answer */
export function sampledText(answer) {
  const c = answer?.content;
  const parts = Array.isArray(c) ? c : c ? [c] : [];
  return parts.filter((x) => x?.type === "text").map((x) => String(x.text)).join(" ");
}

/** The URIs of a roots/list answer. @param {RawAnswer | undefined} answer */
export const rootUris = (answer) => (Array.isArray(answer?.roots) ? answer.roots.map((r) => String(r?.uri)) : []);
