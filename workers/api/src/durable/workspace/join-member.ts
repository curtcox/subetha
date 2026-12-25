// WorkspaceDO: a member's account becomes part of another one (ACCOUNT_MOVE_PLAN.md §6), so its place
// here goes to that account: its handle, rooms, direct messages, and what it saved.
import { chatMemberQueries } from "../../chat-directory-queries.ts";
import { asResult, type RpcResult } from "../../errors.ts";
import type { WorkspaceDO } from "../workspace.ts";
import { syncInbox } from "./attention.ts";
import { dropMember } from "./members.ts";
import { ADMIN, type MemberRow } from "./model.ts";

/** Everything a member has under its account, by table. Its devices and keys aren't here: they are proven for one account. */
const OWN = ["room_members", "room_prefs", "read_cursors", "thread_follows", "notifications", "reminders", "scheduled", "saved_later", "consents", "feeds"];
/** What a member made and can still change or is paid back for. */
const MADE = [["rooms", "created_by"], ["invites", "created_by"], ["webhooks", "created_by"], ["commands", "created_by"], ["commands", "bot"]];

/**
 * Gives `from`'s place to `to`. If `to` is a member already, it keeps its own handle and gains the
 * other's rooms. Can be repeated. Returns the inbox topic that is `to`'s from here on, if it changed hands.
 */
export async function joinMember(wdo: WorkspaceDO, from: string, to: string): Promise<RpcResult<{ inbox: string | null }>> {
  return asResult(async () => {
    const me = wdo.member(from), workspace = wdo.info().workspace;
    if (!me) {
      const own = wdo.member(to); // done before, but maybe not in the directory yet
      if (own) await wdo.d1Member(own);
      await chatMemberQueries.delete(wdo.env.DB).bind(workspace, from).run();
      return { inbox: own ? inboxOf(wdo, to) : null };
    }
    // AI clients it brought in are signed in for that account; they join again from the new one.
    for (const a of wdo.sql.exec<MemberRow>("SELECT account, handle, name, role, kind, agent, joined_at FROM members WHERE substr(account, 1, ?) = ?", from.length + 1, `${from}:`).toArray()) await dropMember(wdo, a);
    const already = wdo.member(to);
    wdo.storage.transactionSync(() => {
      for (const t of OWN) wdo.sql.exec(`UPDATE OR IGNORE ${t} SET account = ? WHERE account = ?`, to, from);
      for (const [t, by] of MADE) wdo.sql.exec(`UPDATE ${t} SET ${by} = ? WHERE ${by} = ?`, to, from);
      if (already) {
        if (ADMIN.has(me.role) && !ADMIN.has(already.role)) wdo.sql.exec("UPDATE members SET role = 'admin' WHERE account = ?", to);
        return;
      }
      wdo.sql.exec("UPDATE members SET account = ? WHERE account = ?", to, from);
      wdo.sql.exec("UPDATE inboxes SET account = ? WHERE account = ?", to, from);
      wdo.sql.exec("UPDATE rooms SET key_reset_at = ? WHERE encrypted = 1 AND room IN (SELECT room FROM room_members WHERE account = ?)", Date.now(), to);
      for (const t of ["room_keys", "chat_devices"]) wdo.sql.exec(`DELETE FROM ${t} WHERE account = ?`, from);
    });
    if (already) await dropMember(wdo, me);
    await chatMemberQueries.delete(wdo.env.DB).bind(workspace, from).run();
    await wdo.d1Member(wdo.member(to)!);
    await wdo.syncRoomsFor(null);
    const inbox = already ? null : inboxOf(wdo, to);
    if (inbox) await syncInbox(wdo, wdo.member(to)!, inbox);
    return { inbox };
  });
}

const inboxOf = (wdo: WorkspaceDO, account: string) => wdo.sql.exec<{ topic: string }>("SELECT topic FROM inboxes WHERE account = ?", account).toArray()[0]?.topic ?? null;

/** How many encrypted rooms the member is in: another account can't read what is in them without the keys. */
export function encryptedRooms(wdo: WorkspaceDO, account: string): number {
  return wdo.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rooms r JOIN room_members rm ON rm.room = r.room WHERE r.encrypted = 1 AND rm.account = ?", account).one().n;
}
