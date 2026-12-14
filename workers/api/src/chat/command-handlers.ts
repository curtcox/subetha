// Running a registered command's webhook or MCP handler (spec/chat.md §3.5). Topic handlers need
// nothing here: they subscribe to the command topic. A webhook gets Slack's slash-command form
// fields, signed like SubEtha's webhooks, and has 3 seconds to answer; an MCP server gets a
// tools/call, with 10 seconds. What either answers becomes the command's first response.
import { CHAT_MARKDOWN, type CommandInvocation } from "@subetha/sdk/chat";
import { signWebhook } from "../delivery/webhook.ts";

export const WEBHOOK_TIMEOUT_MS = 3000;
export const MCP_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 16 * 1024;
const MCP_VERSION = "2025-06-18";

export interface HandlerAnswer { message: string; visibility: "ephemeral" | "in_channel"; content_type: "text/plain" | "text/x-subetha-markdown" }

async function readCapped(r: Response): Promise<string> {
  const text = await r.text();
  if (text.length > MAX_ANSWER_BYTES) throw new Error(`the handler answered more than ${MAX_ANSWER_BYTES / 1024} KB`);
  return text;
}

/** Slack's slash-command payload (application/x-www-form-urlencoded), plus SubEtha's `args`. */
export function slackForm(inv: CommandInvocation, id: string, account: string): URLSearchParams {
  return new URLSearchParams({
    command: `/${inv.command}`, text: inv.text, args: JSON.stringify(inv.args),
    user_id: account, user_name: inv.user, channel_id: inv.room, channel_name: inv.channel ?? "directmessage",
    team_id: inv.workspace, team_domain: inv.workspace, response_url: inv.response_url, trigger_id: id, api_app_id: "subetha",
    ...(inv.thread ? { thread_ts: inv.thread } : {}),
  });
}

/** Reads a Slack-style answer: JSON {text|message, response_type|visibility}, or plain text. */
export function answerOf(body: string, contentType: string | null): HandlerAnswer | null {
  const t = body.trim();
  if (!t) return null;
  if ((contentType ?? "").includes("json") || t.startsWith("{")) {
    let j: Record<string, unknown>;
    try { j = JSON.parse(t) as Record<string, unknown>; } catch { return { message: t, visibility: "ephemeral", content_type: "text/plain" }; }
    const blocks = Array.isArray(j.blocks) ? (j.blocks as { text?: { text?: unknown } }[]).map((b) => b?.text?.text).filter((x): x is string => typeof x === "string").join("\n\n") : "";
    const message = typeof j.message === "string" ? j.message : typeof j.text === "string" ? j.text : blocks;
    if (!message) return null;
    const visibility = j.visibility === "in_channel" || j.response_type === "in_channel" ? "in_channel" : "ephemeral";
    return { message, visibility, content_type: j.content_type === "text/plain" ? "text/plain" : CHAT_MARKDOWN };
  }
  return { message: t, visibility: "ephemeral", content_type: "text/plain" };
}

/** POSTs the invocation to a webhook handler; resolves to its answer (null when it will use response_url). */
export async function callWebhook(url: string, secret: string, inv: CommandInvocation, id: string, account: string): Promise<HandlerAnswer | null> {
  const body = slackForm(inv, id, account).toString();
  let r: Response;
  try {
    r = await fetch(url, {
      method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "SubEtha-Command/1", "x-subetha-command-id": id, "x-subetha-signature": await signWebhook(secret, body) },
    });
  } catch (e) {
    throw new Error((e as Error).name === "TimeoutError" ? `the handler didn't answer within ${WEBHOOK_TIMEOUT_MS / 1000} seconds` : `the handler couldn't be reached: ${(e as Error).message}`);
  }
  if (r.status >= 300 && r.status < 400) throw new Error(`the handler redirected (${r.status}); register its final URL`);
  if (!r.ok) throw new Error(`the handler answered HTTP ${r.status}`);
  return answerOf(await readCapped(r), r.headers.get("content-type"));
}

/** One JSON-RPC result from a Streamable HTTP answer (JSON, or an SSE stream of messages). */
async function rpcResult(r: Response, id: number): Promise<Record<string, unknown>> {
  if (!r.ok) throw new Error(`the MCP server answered HTTP ${r.status}`);
  const text = await readCapped(r);
  const msgs: unknown[] = [];
  if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
    for (const line of text.split(/\r?\n/)) if (line.startsWith("data:")) { try { msgs.push(JSON.parse(line.slice(5).trim())); } catch { /* not JSON */ } }
  } else {
    const j = JSON.parse(text) as unknown;
    msgs.push(...(Array.isArray(j) ? j : [j]));
  }
  const m = msgs.find((x) => (x as { id?: unknown })?.id === id) as { result?: Record<string, unknown>; error?: { message?: string } } | undefined;
  if (!m) throw new Error("the MCP server's answer had no result");
  if (m.error) throw new Error(`the MCP server refused: ${m.error.message ?? "error"}`);
  return m.result ?? {};
}

/**
 * Calls the command's tool on its MCP server (initialize, then tools/call). The tool gets the
 * command's arguments, or `{text}` when the command has no argument schema.
 * When `fetcher` is provided (e.g. DBA-brokered DPoP credential), it performs the signed HTTP calls.
 */
export async function callMcp(
  url: string,
  token: string | null,
  tool: string,
  args: Record<string, unknown>,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<HandlerAnswer | null> {
  const deadline = AbortSignal.timeout(MCP_TIMEOUT_MS);
  let session: string | null = null;
  const post = async (msg: Record<string, unknown>) => {
    try {
      return await fetcher(url, {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", ...msg }), redirect: "manual", signal: deadline,
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "SubEtha-Command/1", "mcp-protocol-version": MCP_VERSION,
          ...(token ? { authorization: `Bearer ${token}` } : {}), ...(session ? { "mcp-session-id": session } : {}),
        },
      });
    } catch (e) {
      throw new Error((e as Error).name === "TimeoutError" ? `the MCP server didn't answer within ${MCP_TIMEOUT_MS / 1000} seconds` : `the MCP server couldn't be reached: ${(e as Error).message}`);
    }
  };
  const init = await post({ id: 1, method: "initialize", params: { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: "subetha-chat", version: "1" } } });
  session = init.headers.get("mcp-session-id");
  await rpcResult(init, 1);
  await post({ method: "notifications/initialized" }).then((r) => r.body?.cancel());
  const result = await rpcResult(await post({ id: 2, method: "tools/call", params: { name: tool, arguments: args } }), 2);
  const text = (Array.isArray(result.content) ? result.content as { type?: string; text?: unknown }[] : [])
    .filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text as string).join("\n\n").trim();
  if (result.isError === true) throw new Error(`the tool failed: ${text || "error"}`);
  if (!text) return null;
  const sc = result.structuredContent as { visibility?: unknown } | undefined;
  return { message: text, visibility: sc?.visibility === "in_channel" ? "in_channel" : "ephemeral", content_type: CHAT_MARKDOWN };
}
