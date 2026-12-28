// Elicitation (MCP_PLAN.md phase 4): confirmations and opt-ins asked of the person through MRTR, plus paging.
import { accountQueries } from "./accounts.ts";
import { isTopic } from "@subetha/sdk/protocol";
import { elicitationModes, inputRequired, inputResponse, McpError, MCP_ERRORS, openRequestState, sealRequestState, type McpContext } from "@subetha/sdk/mcp";
import { hmacSha256Hex, sha256Hex } from "./crypto.ts";
import type { Env, Principal } from "./types.ts";
import { CHAT_RESOURCE_TEMPLATES } from "./mcp-chat.ts";
import { TOPIC_RESOURCE_TEMPLATES } from "./mcp-topics.ts";
import type { Args, Call } from "./mcp-call.ts";
import { runTool } from "./mcp-tools.ts";

// ---------------------------------------------------------------- elicitation (MCP_PLAN.md phase 4)
// 2026-07-28 clients that declare elicitation are asked, through MRTR (input_required, then a
// retry with the answers), where today's answer would be an error the person has to act on or a
// cost they'd want to see first. Other clients get today's answers. requestState is sealed with
// MCP_STATE_SECRET (else a key derived from TRANSFORM_KEYS_SECRET): no secret, no elicitation.

/**
 * Publishes quoted above this (micro-dollars) ask the person first, unless the call says
 * confirm: false. The account's mcp_confirm_above_micros (PATCH /v1/account) overrides it.
 */
const CONFIRM_ABOVE_MICROS = 50_000;

/** Who is calling: the requestState binding key, and the account whose settings apply. */
export interface McpCaller { key: string; accountId: string | null }

export async function confirmAbove(env: Env, accountId: string | null): Promise<number> {
  if (!accountId) return CONFIRM_ABOVE_MICROS;
  return (await accountQueries.mcpConfirmAbove(env.DB).bind(accountId).first<{ v: number | null }>().catch(() => null))?.v ?? CONFIRM_ABOVE_MICROS;
}

export async function stateSecret(env: Env): Promise<string | null> {
  if (env.MCP_STATE_SECRET) return env.MCP_STATE_SECRET;
  const base = env.TRANSFORM_KEYS_SECRET || (env.ENVIRONMENT === "local" ? "subetha-local-only-mcp-state" : "");
  return base ? hmacSha256Hex(base, "subetha mcp request state v1") : null;
}

/** Who a requestState is bound to (the token, device or user, else the bearer credential's digest), and their account. */
export async function mcpCaller(p: Principal | undefined, authz: string | undefined): Promise<McpCaller> {
  if (p?.kind === "token") return { key: `t:${p.tokenId}`, accountId: p.accountId };
  if (p?.kind === "device") return { key: `d:${p.accountId}:${p.deviceId}`, accountId: p.accountId };
  if (p?.kind === "user") return { key: `u:${p.clerkId}`, accountId: p.accountId };
  return { key: `h:${await sha256Hex(authz ?? "")}`, accountId: null };
}

type Elicitor = {
  modes: { form: boolean; url: boolean };
  /** The data a valid requestState for this very call sealed, or null. */
  state: Record<string, unknown> | null;
  /** input_required asking `requests`, sealing `data` for the retry. */
  ask: (requests: Parameters<typeof inputRequired>[0], data?: Record<string, unknown>) => Promise<Record<string, unknown>>;
};
export async function elicitor(secret: string | null, principal: string, p: Record<string, unknown>, ctx: McpContext): Promise<Elicitor> {
  const none = { form: false, url: false };
  const modes = secret ? elicitationModes(ctx) : none;
  if (!secret || (!modes.form && !modes.url)) return { modes: none, state: null, ask: async () => { throw new Error("no elicitation"); } };
  const binding = { method: ctx.method, params: p, principal };
  const state = await openRequestState(secret, p.requestState, binding);
  return { modes, state, ask: async (requests, data = {}) => inputRequired(requests, await sealRequestState(secret, binding, data)) };
}
export const urlRequest = (message: string, url: string) => ({ mode: "url" as const, message, url, elicitationId: crypto.randomUUID() });
export const confirmRequest = (message: string, title: string) => ({
  mode: "form" as const, message,
  requestedSchema: { type: "object" as const, properties: { confirm: { type: "boolean", title, default: false } }, required: ["confirm"] },
});
export interface OptInMechanism { id: string; title?: string; description?: string; risk?: string }
export const optInsRequest = (mechanisms: OptInMechanism[]) => ({
  mode: "form" as const,
  message: `Joining this workspace requires accepting ${mechanisms.length === 1 ? "this opt-in mechanism" : "these opt-in mechanisms"}:`,
  requestedSchema: {
    type: "object" as const,
    properties: Object.fromEntries(mechanisms.map((m) => [
      m.id,
      { type: "boolean", title: m.title || m.id, ...(m.risk || m.description ? { description: m.risk || m.description } : {}), default: false },
    ])),
    required: mechanisms.map((m) => m.id),
  },
});
export const confirmed = (p: Record<string, unknown>) => { const r = inputResponse(p, "confirm"); return r?.action === "accept" && r.content?.confirm === true; };
const usd = (micros: number) => `$${(micros / 1e6).toFixed(micros < 10_000 ? 4 : 2)}`;
const short = (v: unknown) => { const t = JSON.stringify(v ?? {}); return t.length > 600 ? `${t.slice(0, 599)}…` : t; };

/** Opaque list cursors: an offset into the full list, which is small (capped per source). */
const PAGE = 100;
export function page<T>(items: T[], cursor: unknown): { items: T[]; nextCursor?: string } {
  let offset = 0;
  if (cursor !== undefined && cursor !== null) {
    const m = typeof cursor === "string" ? /^o(\d{1,6})$/.exec(cursor) : null;
    if (!m) throw new McpError(MCP_ERRORS.invalidParams, "invalid cursor");
    offset = Number(m[1]);
  }
  const slice = items.slice(offset, offset + PAGE);
  return { items: slice, ...(offset + PAGE < items.length ? { nextCursor: `o${offset + PAGE}` } : {}) };
}
export const RESOURCE_TEMPLATES = [...CHAT_RESOURCE_TEMPLATES, ...TOPIC_RESOURCE_TEMPLATES];

/**
 * What to ask the person before running `name`, or null: a publish quoted above the threshold
 * (unless confirm: false), a workspace that claims a new handle, or a create_topic that changes
 * an existing policy.
 * A quote or read that fails asks nothing: the call itself then says what's wrong.
 */
export async function confirmation(name: string, args: Args, call: Call, threshold: () => Promise<number>): Promise<{ message: string; title: string; maxCostMicros?: number } | null> {
  if (name === "publish" && args.confirm !== false) {
    try {
      const quote = (await runTool("publish", args, call, true)) as { price_microdollars?: number; retention_usd_nanos?: number; plan?: { cost_micros?: number }[]; forwards?: { plan?: { cost_micros?: number }[] }[] };
      const price = Number(quote?.price_microdollars);
      if (Number.isFinite(price) && price > await threshold()) {
        const plan = Array.isArray(quote?.plan) ? quote.plan : [];
        // The cap bounds deliveries. Only the topic's owner pays those (and is quoted retention);
        // anyone else's quote leaves them out, so capping by it would drop the owner's deliveries.
        const owns = quote.retention_usd_nanos !== undefined;
        // A forwarded message's cap covers the topics it reaches too (ROUTING_PLAN.md [R14]).
        const all = [...plan, ...(Array.isArray(quote.forwards) ? quote.forwards.flatMap((f) => f.plan ?? []) : [])];
        const maxCostMicros = plan.length ? all.reduce((n, d) => n + (Number(d?.cost_micros) || 0), 0) : owns ? price : undefined;
        return { title: `Publish for ${usd(price)}`, message: `Publishing this to ${String(args.topic)} will cost about ${usd(price)} from your SubEtha balance. Delivery plan: ${short(quote.plan)}`, ...(maxCostMicros !== undefined ? { maxCostMicros } : {}) };
      }
    } catch { /* the publish itself reports it */ }
  }
  if (name === "chat_create_workspace" && args.claim_handle === true) {
    try {
      const quote = (await runTool("chat_workspace_quote", { workspace: args.workspace }, call)) as { handle?: string; owned?: boolean; available?: boolean; price_usd_micros?: number };
      const price = Number(quote.price_usd_micros);
      if (!quote.owned && quote.available && Number.isFinite(price)) {
        return { title: `Claim @${quote.handle} for ${usd(price)}`, message: `Claim the handle @${quote.handle} for ${usd(price)} from your SubEtha balance, and make a workspace on it? A handle can't be renamed.` };
      }
    } catch { /* the call itself reports it */ }
  }
  if (name === "create_topic" && typeof args.topic === "string" && isTopic(args.topic)) {
    const r = await call(`/v1/topics/${args.topic}`).catch(() => null);
    if (r?.ok) {
      const existing = ((await r.json()) as { policy?: unknown }).policy ?? {};
      let next: unknown;
      // Loaded here, not at the top: accounts.ts imports JSON, which scripts/generate-tool-catalog.mjs (Node) can't.
      const { validatePolicy } = await import("./accounts.ts");
      try { next = validatePolicy(args.policy ?? {}); } catch { return null; } // the call reports it
      if (canonicalJson(existing) !== canonicalJson(next)) {
        return { title: "Replace the policy", message: `${args.topic} already exists. Replace its policy ${short(existing)} with ${short(next)}?` };
      }
    }
  }
  return null;
}
const canonicalJson = (v: unknown): string => Array.isArray(v) ? `[${v.map(canonicalJson).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v) ?? "null";
