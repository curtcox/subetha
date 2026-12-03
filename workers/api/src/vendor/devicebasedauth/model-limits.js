/**
 * Model-broker grant caveats (STATUS B17 VX10, spec/evaluation.md §3.5): audience-enforced limits
 * on model calls — output token caps, allowed payers in preference order, pinned provider link
 * ids, and allowed model tools. Validated by every verifier and returned in `caveats`.
 */

export const BROKER_PAYERS = Object.freeze(['linked', 'link', 'balance']);
export const BROKER_SERVER_TOOLS = Object.freeze(['web_search', 'web_fetch', 'code_execution', 'file_search', 'image_generation']);
export const MAX_OUTPUT_TOKENS = 64_000;
export const MAX_GRANT_LINKS = 16;
export const MAX_GRANT_TOOLS = 64;
export const GRANT_LINK_ID = /^lnk_[0-9A-Z]{16}$/;
export const GRANT_TOOL_FUNCTION = /^function:[A-Za-z0-9_.-]{1,128}$/;
export const MODEL_LIMIT_KEYS = Object.freeze(['max_output_tokens', 'payers', 'links', 'tools']);
export const CAVEAT_KEYS = Object.freeze(['spend_usd_per_month', ...MODEL_LIMIT_KEYS]);

function distinctStrings(value, max, test) {
  return Array.isArray(value) && value.length >= 1 && value.length <= max
    && value.every(item => typeof item === 'string' && test(item))
    && new Set(value).size === value.length;
}

/** True when a string is a valid `limits.tools` entry. */
export function validGrantTool(entry) {
  return entry === 'function' || BROKER_SERVER_TOOLS.includes(entry) || GRANT_TOOL_FUNCTION.test(entry);
}

/** True when a grant's `limits.tools` list permits `requested` (`function:<name>` or a server tool). */
export function toolAllowedByGrant(grantTools, requested) {
  if (!Array.isArray(grantTools) || typeof requested !== 'string') return false;
  if (requested.startsWith('function:')) return grantTools.includes('function') || grantTools.includes(requested);
  return grantTools.includes(requested);
}

/** Append validation errors for model-broker members of `grant.limits`. */
export function validateModelLimits(limits, path, errors) {
  const { max_output_tokens: output, payers, links, tools } = limits;
  if (output !== undefined && !(Number.isSafeInteger(output) && output >= 1 && output <= MAX_OUTPUT_TOKENS)) {
    errors.push(`${path}.max_output_tokens must be an integer from 1 to ${MAX_OUTPUT_TOKENS.toLocaleString('en-US')}`);
  }
  if (payers !== undefined && !distinctStrings(payers, BROKER_PAYERS.length, p => BROKER_PAYERS.includes(p))) {
    errors.push(`${path}.payers must list 1–${BROKER_PAYERS.length} distinct payers from ${BROKER_PAYERS.join(', ')}`);
  }
  if (links !== undefined && !distinctStrings(links, MAX_GRANT_LINKS, l => GRANT_LINK_ID.test(l))) {
    errors.push(`${path}.links must list 1–${MAX_GRANT_LINKS} distinct link ids like "lnk_…"`);
  }
  if (tools !== undefined && !distinctStrings(tools, MAX_GRANT_TOOLS, validGrantTool)) {
    errors.push(`${path}.tools must list 1–${MAX_GRANT_TOOLS} distinct tools ("function", "function:<name>", or from ${BROKER_SERVER_TOOLS.join(', ')})`);
  }
}

/** Audience-enforced caveats carried by a grant's `limits` (shallow-copying lists). */
export function grantCaveats(grant) {
  const limits = grant?.limits;
  if (!limits || typeof limits !== 'object') return {};
  const out = {};
  for (const key of CAVEAT_KEYS) {
    if (limits[key] !== undefined) out[key] = Array.isArray(limits[key]) ? [...limits[key]] : limits[key];
  }
  return out;
}

const joinOr = items => items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;

/** Plain-English clauses for describeGrant. */
export function describeModelLimits(limits) {
  if (!limits) return [];
  const parts = [];
  if (limits.max_output_tokens !== undefined) parts.push(`at most ${limits.max_output_tokens} output tokens per model call`);
  if (Array.isArray(limits.payers) && limits.payers.length) parts.push(`paying via ${limits.payers.join(', then ')}`);
  if (Array.isArray(limits.links) && limits.links.length) {
    parts.push(`only through provider link${limits.links.length > 1 ? 's' : ''} ${joinOr(limits.links)}`);
  }
  if (Array.isArray(limits.tools) && limits.tools.length) parts.push(`allowing only tools ${joinOr(limits.tools)}`);
  return parts;
}
