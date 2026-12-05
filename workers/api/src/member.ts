// Chat member keys (auth.ts chatMember): an account id, or `<account>:<credential>` for an AI
// client connected through devicebasedauth.org that is a member of its own.

/** The account that pays for a chat member: the part of its key before any ":". */
export function memberAccount(member: string): string {
  const i = member.indexOf(":");
  return i < 0 ? member : member.slice(0, i);
}

/**
 * Who a caller is in a chat topic of `workspace`: the existing member its connection is linked to
 * there (chat/links.ts), else its own member key, else its account.
 */
export function chatWho(c: { accountId: string | null; member?: string | null; chatLinks?: Record<string, string> | null }, workspace: string | null | undefined): string | null {
  const ws = workspace?.replace(/^@/, "");
  return (ws && c.chatLinks?.[ws]) || c.member || c.accountId;
}

/** The workspace handle of a chat topic name (`@acme/c_general` → `acme`). */
export function topicWorkspace(topic: string): string | null {
  return /^@?([a-z0-9-]+)\//.exec(topic)?.[1] ?? null;
}
