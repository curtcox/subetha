// Who is who in a chat topic.

/**
 * Who a caller is in a chat topic of `workspace`: the existing member its connection is linked to
 * there (chat/links.ts), else its own member key, else its account.
 */
export function chatWho(c: { accountId: string | null; member?: string | null; actsAs?: Record<string, string> | null }, workspace: string | null | undefined): string | null {
  const ws = workspace?.replace(/^@/, "");
  return (ws && c.actsAs?.[ws]) || c.member || c.accountId;
}

/** The workspace handle of a chat topic name (`@acme/c_general` → `acme`). */
export function topicWorkspace(topic: string): string | null {
  return /^@?([a-z0-9-]+)\//.exec(topic)?.[1] ?? null;
}
