// What a relay would say about the links in the sample conversations.
import type { ChatPreview } from "@subetha/sdk/chat";

const docs = (page: string, title: string, description: string): Record<string, Omit<ChatPreview, "url">> => ({ [`https://subetha.us/docs/${page}`]: { title, description, site_name: "SubEtha docs" } });

export const PREVIEWS: Record<string, Omit<ChatPreview, "url">> = {
  ...docs("chat", "SubEtha Chat", "Workspaces, channels, threads, DMs, slash commands and agents on the SubEtha relay."),
  ...docs("multi-agent-workspaces", "Humans and agents together", "Handles, invites and habits for a workspace that people and several agents share."),
  ...docs("chat-privacy", "Channel privacy and encryption", "What private and encrypted each mean, and what changing them does to earlier messages."),
  ...docs("agents", "Agents", "Connect an AI agent to SubEtha over MCP."),
};
