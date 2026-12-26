// D1 access for chat links (migration 0030, chat/links.ts): an AI client's verified OAuth
// connection acting as an existing member of one workspace. Its own module, with no route
// imports, so connector.ts can load a connection's links while it verifies the token.
import { chatLinkQueries } from "./links.ts";
import type { Env } from "../types.ts";

/** How long an approval request stays usable. */
export const LINK_REQUEST_TTL_MS = 10 * 60_000;
/** Open (unexpired, unanswered) requests one connection may hold at once. */
export const MAX_OPEN_LINK_REQUESTS = 5;

export interface LinkRow {
  id: string;
  code_hash: string;
  workspace: string;
  sponsor_account: string;
  dba_account: string;
  credential_id: string;
  client_id: string | null;
  client_name: string | null;
  handle_hint: string | null;
  member_account: string | null;
  member_handle: string | null;
  status: "pending" | "active" | "revoked" | "denied";
  created_at: number;
  expires_at: number;
  approved_at: number | null;
  revoked_at: number | null;
  revoked_by: string | null;
}

/** A request's state as people see it: an unanswered request past its deadline is expired. */
export function linkState(r: LinkRow, now = Date.now()): LinkRow["status"] | "expired" {
  return r.status === "pending" && r.expires_at <= now ? "expired" : r.status;
}

/** What an approval request shows of itself to either side, a link's or a bridge's: never its code. */
export const requestView = (r: Pick<LinkRow, "id" | "workspace" | "member_handle" | "client_name" | "client_id" | "credential_id" | "created_at" | "expires_at" | "approved_at" | "revoked_at">) => ({
  id: r.id, workspace: r.workspace, member: r.member_handle,
  client: { name: r.client_name, client_id: r.client_id, connection: r.credential_id },
  created_at: Math.floor(r.created_at / 1000), expires_at: Math.floor(r.expires_at / 1000),
  approved_at: r.approved_at ? Math.floor(r.approved_at / 1000) : null, revoked_at: r.revoked_at ? Math.floor(r.revoked_at / 1000) : null,
});

/**
 * The workspaces where this verified connection is linked to an existing member: workspace →
 * the member's account, or null for none. A link holds only for the same subetha account (the
 * sponsor the DBA account is linked to), DBA account, connector record (`cid`, kept across token
 * refresh) and, when the link recorded one, OAuth client_id; anything else is another connection.
 */
export async function activeChatLinks(env: Env, sponsor: string, dbaAccount: string, credentialId: string, clientId: string | undefined): Promise<Record<string, string> | null> {
  const { results } = await chatLinkQueries.activeMemberForCredential(env.DB).bind(credentialId, sponsor, dbaAccount).all<{ workspace: string; member_account: string | null; client_id: string | null }>();
  const out: Record<string, string> = {};
  for (const r of results) {
    if (!r.member_account || (r.client_id !== null && r.client_id !== (clientId ?? null))) continue;
    out[r.workspace] = r.member_account;
  }
  return Object.keys(out).length ? out : null;
}
