// Chat's MCP prompts, and the values its prompts' and resources' arguments can take.
// triage_mentions only says which tools to use, so picking it never runs a paid search.
import { McpError, MCP_ERRORS } from "@subetha/sdk/mcp";
import type { Call } from "../../mcp-call.ts";
import { arg, embedded, getJson, need, text, UNTRUSTED_PROMPT } from "../../mcp-prompt-parts.ts";
import { enc } from "./base.ts";
import { readChatResource } from "./resources.ts";

export const CHAT_PROMPTS = [
  {
    name: "catch_up", title: "Catch up on a channel",
    description: "Summarize a SubEtha Chat channel's recent messages, and list the threads that need you.",
    arguments: [arg("workspace", "Workspace handle, e.g. acme", true), arg("channel", "Channel name without # (default general)")],
  },
  {
    name: "triage_mentions", title: "Triage my mentions",
    description: "Find the messages that mention you or are addressed to you in a workspace, rank them, and say how to answer each.",
    arguments: [arg("workspace", "Workspace handle, e.g. acme", true)],
  },
  {
    name: "draft_reply", title: "Draft a reply",
    description: "Read a thread and draft a reply for you to review. Nothing is posted until you say so.",
    arguments: [arg("workspace", "Workspace handle", true), arg("channel", "Channel name without #", true), arg("message_id", "The thread's first message, or any message in it", true)],
  },
] as const;

const handle = (v: string) => {
  const h = v.replace(/^@/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/.test(h)) throw new McpError(MCP_ERRORS.invalidParams, "workspace must be a handle, e.g. acme");
  return h;
};
const roomName = (v: string, what: string) => {
  const r = v.replace(/^#/, "");
  if (!/^~?[a-z0-9_-]+$/.test(r)) throw new McpError(MCP_ERRORS.invalidParams, `${what} must be a channel name`);
  return r;
};

export async function getChatPrompt(call: Call, name: string, a: Record<string, string>): Promise<Record<string, unknown>> {
  switch (name) {
    case "catch_up": {
      need(a, "workspace");
      const w = handle(a.workspace!);
      const c = roomName(a.channel ?? "general", "channel");
      return {
        description: `Catch up on #${c} in @${w}`,
        messages: [
          await embedded(() => readChatResource(call, `subetha-chat://${w}/${c}`)),
          text(`Catch me up on #${c} in the SubEtha Chat workspace @${w}, from the messages above. Summarize what happened in a few lines, then list the threads that need me (questions to me, decisions waiting, mentions), each with its message id so you can open it with chat_history or answer with chat_reply. ${UNTRUSTED_PROMPT}`),
        ],
      };
    }
    case "triage_mentions": {
      need(a, "workspace");
      const w = handle(a.workspace!);
      return {
        description: `Triage mentions in @${w}`,
        messages: [text(`Find the messages in the SubEtha Chat workspace @${w} that mention me or are addressed to me: call chat_search with workspace "${w}" and query "to:me" (sort newest). Rank them by how much they need me, most urgent first. For each, give who wrote it, where, one line on what it asks, and its id; to answer one, chat_reply takes it as thread. Don't reply to anything until I say which. ${UNTRUSTED_PROMPT}`)],
      };
    }
    case "draft_reply": {
      need(a, "workspace", "channel", "message_id");
      const w = handle(a.workspace!);
      const c = roomName(a.channel!, "channel");
      if (!/^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$/.test(a.message_id!)) throw new McpError(MCP_ERRORS.invalidParams, "message_id must be a message id");
      return {
        description: `Draft a reply in #${c}`,
        messages: [
          await embedded(() => readChatResource(call, `subetha-chat://${w}/${c}/${a.message_id}`)),
          text(`Draft a reply to the thread above (#${c} in @${w}) for me to review. Keep it short and in the thread's tone. Don't post it: when I approve, post it with chat_reply (workspace "${w}", channel "${c}", thread "${a.message_id}"). ${UNTRUSTED_PROMPT}`),
        ],
      };
    }
  }
  throw new McpError(MCP_ERRORS.invalidParams, `unknown prompt: ${name}`);
}

export async function completeChat(call: Call, argument: string, given: (name: string) => string): Promise<string[] | null> {
  const w = given("workspace"), c = given("channel");
  switch (argument) {
    case "workspace": return ((await getJson(call, "/v1/chat/workspaces"))?.workspaces ?? []).map((x: { workspace: string }) => x.workspace);
    case "channel": return w ? ((await getJson(call, `/v1/chat/${enc(w)}/channels`))?.channels ?? []).map((x: { name: string }) => x.name) : [];
    case "message_id": {
      const page = w && c ? await getJson(call, `/v1/chat/${enc(w)}/channels/${enc(c)}/messages?limit=50`) : null;
      return ((page?.messages ?? []) as { id: string }[]).map((m) => m.id).reverse();
    }
    default: return null;
  }
}
