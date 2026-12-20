// Invite links and funded invites (spec/chat.md §3.2). An invite is a code, shared as a URL
// (`/join/@<workspace>/<code>`) that serves people, agents, browsers and curl alike. An invite can
// carry credit for each person who joins with it: the whole amount (credit × max_uses) is taken
// from the inviter's balance when the invite is made, each join gives its share to the new member,
// and what nobody claimed goes back to the inviter once the invite is revoked, expires or the
// workspace is deleted.
import { rpcError } from "../errors.ts";
import type { ChatRole, MemberKind } from "../chat/types.ts";
import type { OptIn } from "./workspace-policy.ts";

/** The most credit one invite may give each person who joins with it (µ$): $25. */
export const MAX_INVITE_CREDIT_MICROS = 25_000_000;

/**
 * Gifts owed to members who joined with a funded invite. Written in the same transaction as the
 * membership and paid right after; the alarm retries any that didn't get through.
 */
export const INVITE_GIFTS_SCHEMA = `CREATE TABLE IF NOT EXISTS invite_gifts (invite TEXT NOT NULL, account TEXT NOT NULL, amount INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, PRIMARY KEY (invite, account));`;

/** Adds the funding columns to invites made before funded invites. */
export function migrateInvites(sql: SqlStorage) {
  if (sql.exec("SELECT 1 FROM pragma_table_info('invites') WHERE name = 'fund_micros'").toArray().length) return;
  // fund_micros: credit per join. settled: the unclaimed rest has gone back to the inviter.
  sql.exec("ALTER TABLE invites ADD COLUMN fund_micros INTEGER NOT NULL DEFAULT 0");
  sql.exec("ALTER TABLE invites ADD COLUMN settled INTEGER NOT NULL DEFAULT 0");
}

/** Who pays for a funded invite: the inviter's credential, whose spend caps apply to the hold. */
export interface InvitePayer { tokenId: string | null; caps: { tokenDaily: number | null; tokenTotal: number | null } }

/** Credit per join, in µ$ (whole cents), from `credit_usd`. */
export function parseCredit(v: unknown, maxUses: number | null): number {
  if (v === undefined || v === null || v === 0) return 0;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw rpcError("bad_request", "credit_usd must be a non-negative number");
  const micros = Math.round(v * 100) * 10_000;
  if (micros > MAX_INVITE_CREDIT_MICROS) throw rpcError("bad_request", `credit_usd is at most ${MAX_INVITE_CREDIT_MICROS / 1e6} per person`);
  if (micros > 0 && maxUses === null) throw rpcError("bad_request", "an invite with credit needs max_uses: the credit for every use is held when it is made");
  return micros;
}

export const inviteUrl = (base: string, ws: string, code: string) => `${base}/join/@${ws}/${code}`;

export type InviteState = "open" | "used_up" | "expired" | "revoked";
export function inviteState(r: { revoked: number; expires: number | null; max_uses: number | null; uses: number }, nowS = Math.floor(Date.now() / 1000)): InviteState {
  if (r.revoked) return "revoked";
  if (r.expires !== null && r.expires < nowS) return "expired";
  if (r.max_uses !== null && r.uses >= r.max_uses) return "used_up";
  return "open";
}

/** What anyone holding the code may see before joining (GET /join/@ws/<code>). */
export interface InvitePreview {
  workspace: string; name: string; description: string; invited_by: string | null;
  role: ChatRole; kind: MemberKind; credit_usd_micros: number; expires: number | null; uses_left: number | null;
  member_count: number; opt_ins: OptIn[];
}
