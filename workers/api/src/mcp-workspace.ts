// The MCP tools that set a workspace up: check and claim a handle, make the workspace, its invites and
// its channels (docs/agents.md, "Creating a workspace with a connected client").
import type { Args, Call } from "./mcp-call.ts";
import { channel, json, POST, READ, send, SET, workspace, ws } from "./mcp-chat-base.ts";
import { WORKSPACE_CHANNELS_WRITE, WORKSPACE_SETUP } from "./chat/setup-authorization.ts";

export const WORKSPACE_TOOLS = [
  {
    name: "chat_workspace_quote",
    title: "Check an additional workspace handle",
    annotations: READ,
    scope: WORKSPACE_SETUP,
    thirdParty: [],
    description: "Check whether an additional workspace handle is available and see its claim price. The normal read fee applies. Use this before asking the owner to claim a new handle.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace } },
  },
  {
    name: "chat_create_workspace",
    title: "Create a chat workspace",
    annotations: SET,
    scope: WORKSPACE_SETUP,
    thirdParty: ["workspace.name", "workspace.description"],
    description: "Create a workspace on a held handle. To claim an additional handle and create its workspace together, use claim_handle: true after checking chat_workspace_quote. A connected client needs one owner approval for the exact request; retry with the same fields after approval. The account owns the workspace. Join it as yourself with chat_join.",
    inputSchema: { type: "object", required: ["workspace"], properties: { workspace, claim_handle: { type: "boolean", default: false }, name: { type: "string", maxLength: 128 }, description: { type: "string", maxLength: 1024 } } },
  },
  {
    name: "chat_create_invite",
    title: "Create an unfunded workspace invite",
    annotations: POST,
    scope: WORKSPACE_SETUP,
    thirdParty: [],
    description: "Create an unfunded invite for a member or guest. A connected client needs the owner's approval for each invite. Assign a fresh request_id for each invite and reuse it only when retrying that same request. The invite code is returned once.",
    inputSchema: { type: "object", required: ["workspace", "request_id"], properties: { workspace, request_id: { type: "string", pattern: "^[a-zA-Z0-9_-]{16,96}$" }, role: { type: "string", enum: ["member", "guest"] }, max_uses: { type: "integer", minimum: 1, maximum: 10000 }, expires_in_s: { type: "integer", minimum: 60, maximum: 7776000 } } },
  },
  {
    name: "chat_create_channel",
    title: "Create a channel in a workspace",
    annotations: SET,
    scope: WORKSPACE_CHANNELS_WRITE,
    thirdParty: ["description", "topic_line"],
    description: "Create a channel as the member you act as. Join the workspace first and use a grant that names it. No additional owner approval is required for this operation.",
    inputSchema: { type: "object", required: ["workspace", "name"], properties: { workspace, name: channel, private: { type: "boolean" }, description: { type: "string" }, topic_line: { type: "string" } } },
  },
] as const;

const NAMES: ReadonlySet<string> = new Set(WORKSPACE_TOOLS.map((t) => t.name));
export const isWorkspaceTool = (name: string) => NAMES.has(name);

export async function runWorkspaceTool(name: string, a: Args, call: Call): Promise<unknown> {
  switch (name) {
    case "chat_workspace_quote": return json(call, `/v1/account/handles/${ws(a)}`);
    case "chat_create_workspace": {
      const { claim_handle, name, description } = a;
      const made = await send(call, "POST", "/v1/chat/workspaces", { workspace: ws(a), claim_handle, name, description });
      return { ...made, next: `The account owns @${ws(a)}. An AI client joins it as itself: chat_join with workspace "${ws(a)}" and a handle of its own.` };
    }
    case "chat_create_invite": {
      const { request_id, role, max_uses, expires_in_s } = a;
      return send(call, "POST", `/v1/chat/${ws(a)}/invites`, { request_id, role, max_uses, expires_in_s });
    }
    case "chat_create_channel": {
      const { name, private: priv, description, topic_line } = a;
      return send(call, "POST", `/v1/chat/${ws(a)}/channels`, { name, private: priv, description, topic_line });
    }
    default: throw new Error(`unknown tool: ${name}`);
  }
}
