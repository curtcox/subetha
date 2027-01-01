// Output schemas for chat's MCP tools, open as the core's are (../../mcp-schemas.ts).
import { arr, B, D, I, obj, relayAnswer, S, type Schema } from "../../mcp-schemas.ts";

const chatMessage = obj("A chat message", {
  id: S("Message id (ULID)"), time: I("Unix time in seconds"), from: D("Who sent it: {account, handle, kind}"),
  message: D("Message text (absent in encrypted rooms: see enc)"), thread: D("The thread's first message id, for replies"),
  reply_count: D("Replies in its thread"),
});

export const CHAT_OUTPUT: Record<string, Schema> = {
  chat_workspace_quote: obj("Current handle availability and claim price", { handle: S("Handle"), owned: D("The account already holds the handle"), available: D("The account can claim it"), price_usd_micros: { type: "integer" } }, ["handle", "owned", "available", "price_usd_micros"]),
  chat_create_workspace: relayAnswer("The workspace and its general channel, and in next how to join it"),
  chat_create_invite: relayAnswer("An unfunded invite and its one-time code"),
  chat_create_channel: relayAnswer("The new channel"),
  chat_list_channels: obj("Without a workspace: your workspaces. With one: its channels and your DMs", {
    workspaces: arr("Workspaces you belong to (and, connected with OAuth, joinable ones)", obj("A workspace", { workspace: S("Its handle"), handle: D("Your handle there"), linked: D("Whether you act as a linked member"), joinable: D("Whether you can join it") })),
    channels: arr("Channels you can see", obj("A channel", { name: S("Name without #"), member: D("Whether you are in it"), encrypted: D("Whether it is end-to-end encrypted") })),
    dms: arr("Your direct messages", obj("A DM", { id: S("DM id"), encrypted: D("Whether it is end-to-end encrypted") })),
  }),
  chat_members: obj("Who is in the workspace", { members: arr("Members", obj("A member", { handle: S("Handle"), name: D("Display name"), kind: D("human, bot or agent"), role: D("Role"), agent: D("The agent's label, for agents"), invited_by: D("Who vouched for them") })) }, ["members"]),
  chat_invite: relayAnswer("What the invite is for"),
  chat_join: relayAnswer("Your new membership"),
  chat_link: obj("A request to act as an existing member", { approval_url: S("For the member to open, signed in, within 10 minutes") }),
  chat_unlink: obj("What was unlinked", { workspace: S("Workspace"), unlinked: arr("Link ids ended", { type: "string" }) }, ["workspace", "unlinked"]),
  chat_bridge_pair: obj("A request to approve a chat bridge", { approval_url: S("For the member to open, signed in, within 10 minutes"), verification_code: D("For the member to compare with the bridge's") }),
  chat_bridge_status: obj("Readiness for encrypted rooms, step by step", {
    workspace: S("Workspace"), ready: B("Whether encrypted rooms can be used now"), linked: D("Whether this connection acts as a member"),
    bridge: D("The paired bridge"), rooms: D("Encrypted rooms and whether the bridge holds their keys"), next: D("What to do next"),
  }, ["workspace", "ready"]),
  chat_profile: relayAnswer("Your updated membership"),
  chat_history: obj("A page of messages", { messages: arr("Messages", chatMessage), encrypted_note: S("Present when the room is end-to-end encrypted") }, ["messages"]),
  chat_search: obj("Search results", { results: arr("Matches", obj("A match")), has_more: D("Whether there are more"), cursor: D("Pass as cursor for the next page") }),
  chat_post: relayAnswer("The posted message"),
  chat_reply: relayAnswer("The posted reply"),
  chat_react: relayAnswer("The reaction"),
  chat_follow: relayAnswer("Whether you follow the thread"),
  chat_remind: relayAnswer("The reminder"),
  chat_run_command: relayAnswer("What the command answered"),
  chat_wait_for_mention: obj("The next mention or DM, or timeout: true", {
    timeout: D("True when nothing came in time"), notification: D("The inbox notification"), since: D("Pass as since next time"),
    workspace: D("Workspace"), channel: D("Channel, if any"), dm: D("DM id, if any"), message: D("The message (null if it can't be read)"),
    reply_thread: D("The thread to reply in"),
  }),
};

/** Command tools (cmd__…). */
export const COMMAND_OUTPUT: Schema = relayAnswer("What the command answered");
