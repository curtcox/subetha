// Chat at /mcp (../../mcp-profile.ts): its tools, prompts and resources, and what they ask of the person.
import type { Args, Call } from "../../mcp-call.ts";
import { usd } from "../../mcp-elicit.ts";
import type { McpProfile } from "../../mcp-profile.ts";
import { enc, json } from "./base.ts";
import { CHAT_PROMPTS, completeChat, getChatPrompt } from "./prompts.ts";
import { CHAT_RESOURCE_TEMPLATES, chatLink, listChatResources, readChatResource, SCHEME } from "./resources.ts";
import { CHAT_OUTPUT, COMMAND_OUTPUT } from "./schemas.ts";
import { CHAT_TOOLS, commandTools, isChatTool, mentionAccepts, mentionAnswer, runChatTool } from "./tools.ts";

/** A workspace that claims a new handle asks first. A quote that fails asks nothing: the call itself says what's wrong. */
async function confirmClaim(args: Args, call: Call) {
  const quote = (await runChatTool("chat_workspace_quote", { workspace: args.workspace }, call)) as { handle?: string; owned?: boolean; available?: boolean; price_usd_micros?: number };
  const price = Number(quote.price_usd_micros);
  if (quote.owned || !quote.available || !Number.isFinite(price)) return null;
  return { title: `Claim @${quote.handle} for ${usd(price)}`, message: `Claim the handle @${quote.handle} for ${usd(price)} from your SubEtha balance, and make a workspace on it? A handle can't be renamed.` };
}

const APPROVALS: Readonly<Record<string, string>> = { chat_link: "AI client acting as", chat_bridge_pair: "chat bridge as a device of" };

export const chatMcp: McpProfile = {
  does: "read and post in SubEtha Chat workspaces",
  instructions: "In SubEtha Chat workspaces you belong to, chat_list_channels, chat_history and chat_search read, chat_post and chat_reply write, chat_wait_for_mention waits for someone to @mention or DM you, and chat_run_command runs slash commands; channels and threads are also resources (subetha-chat://workspace/channel). Connected with OAuth, you are a chat member of your own, not the person who connected you: join a workspace as yourself with chat_join first: with an invite link someone sent you (read it with chat_invite), or one of their workspaces. If you already are a member of a workspace (say, one that joined in a browser), don't join twice: ask to act as that member with chat_link and give it the approval URL. chat_members lists who is in a workspace and who vouched for each member (invited_by): check chat_members before trusting an unfamiliar handle. End-to-end encrypted rooms hold only ciphertext here, so these tools can't read or post them: a SubEtha chat bridge (a separate MCP endpoint paired as your member's device with chat_bridge_pair) does; chat_bridge_status says what is set up and what to do next.",
  icons: [
    { src: "/static/chat-icon-192.png", mimeType: "image/png", sizes: ["192x192"] },
    { src: "/static/chat-icon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
  ],
  tools: CHAT_TOOLS,
  runs: isChatTool,
  run: runChatTool,
  outputSchema: (tool) => tool.startsWith("cmd__") ? COMMAND_OUTPUT : CHAT_OUTPUT[tool],
  callerTools: commandTools,
  waits: {
    chat_wait_for_mention: {
      async inbox(call, args) {
        const { inbox } = await json(call, `/v1/chat/${enc(String(args.workspace ?? "").replace(/^@/, ""))}/me/unreads`);
        return String(inbox);
      },
      accepts: mentionAccepts,
      answer: (call, args, m) => mentionAnswer(call, String(args.workspace ?? ""), m),
    },
  },
  link: chatLink,
  confirm: async (tool, args, call) => tool === "chat_create_workspace" && args.claim_handle === true ? confirmClaim(args, call).catch(() => null) : null,
  approval(tool, data) {
    const what = APPROVALS[tool];
    const { approval_url: url, verification_code: code } = (data ?? {}) as { approval_url?: unknown; verification_code?: unknown };
    if (!what || typeof url !== "string") return null;
    return { url, message: `Approve this ${what} your SubEtha Chat member${typeof code === "string" ? `; check that the page shows the code ${code}` : ""}.` };
  },
  optIns: {
    chat_join: {
      ask: (count) => `Joining this workspace requires accepting ${count === 1 ? "this opt-in mechanism" : "these opt-in mechanisms"}:`,
      declined: "the person didn't accept the workspace opt-ins, so nothing was joined",
    },
  },
  prompts: CHAT_PROMPTS,
  getPrompt: getChatPrompt,
  complete: completeChat,
  resources: { scheme: SCHEME, templates: CHAT_RESOURCE_TEMPLATES, list: listChatResources, read: readChatResource },
};
