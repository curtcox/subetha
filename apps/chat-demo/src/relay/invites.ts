// Invites in the demo (spec/chat.md §3.2): making them, what their link says, and joining with one.
import type { ChatInvite, ChatInvitePreview, ChatInviteState, ChatLinkJoin, ChatMember, ChatMemberKind, ChatRole } from "@subetha/sdk/chat";
import { acceptToJoin, optIns } from "./policy.ts";
import type { DemoRelay } from "./relay.ts";
import { isAdmin, isChannel, newId, nowS, RELAY, RelayError, type DemoWorkspace } from "./state.ts";

type Stored = DemoWorkspace["invites"][number];
const stateOf = (i: Stored): ChatInviteState => (i.revoked ? "revoked" : i.expires !== null && i.expires <= nowS() ? "expired" : i.max_uses !== null && i.uses >= i.max_uses ? "used_up" : "open");
const view = ({ code: _, ...i }: Stored): ChatInvite => ({ ...i, state: stateOf(i as Stored) });
const linkOf = (ws: string, code: string) => `${RELAY}/join/@${ws}/${code}`;

export function makeInvite(ws: DemoWorkspace, by: string, o: Partial<Pick<Stored, "role" | "kind" | "max_uses" | "code">> & { expires_in_s?: number }): ChatInvite & { code: string; url: string } {
  const code = o.code ?? newId("inv_", 24), now = nowS();
  const invite: Stored = { id: newId("ivt_"), code, role: o.role ?? "member", kind: o.kind ?? "human", max_uses: o.max_uses ?? null, uses: 0, expires: now + (o.expires_in_s ?? 7 * 86400), created_by: by, created_at: now, revoked: false, state: "open", credit_usd_micros: 0 };
  ws.invites.unshift(invite);
  return { ...view(invite), code, url: linkOf(ws.name, code) };
}

export function inviteRoutes(ws: DemoWorkspace, you: ChatMember, method: string, id: string | undefined, body: Record<string, unknown>) {
  if (you.role === "guest" || you.role === "bot") throw new RelayError("forbidden", "guests and bots can't invite");
  if (method === "GET") return { invites: ws.invites.filter((i) => isAdmin(you) || i.created_by === you.handle).map(view) };
  if (method === "POST") return makeInvite(ws, you.handle, body);
  const invite = ws.invites.find((i) => i.id === id);
  if (!invite) throw new RelayError("not_found", "no such invite");
  invite.revoked = true;
  return { revoked: true, refunded_usd_micros: 0 };
}

function openInvite(relay: DemoRelay, name: string, code: string) {
  const ws = relay.state.workspaces.find((w) => w.name === name), invite = ws?.invites.find((i) => i.code === code);
  if (!ws || !invite || stateOf(invite) !== "open") throw new RelayError("not_found", "this invite is invalid, used up, revoked or expired");
  return { ws, invite };
}

/** What an invite link says about itself. */
export function previewInvite(relay: DemoRelay, name: string, code: string): ChatInvitePreview {
  const { ws, invite } = openInvite(relay, name, code), url = linkOf(name, code);
  return {
    type: "subetha.chat.invite", v: 1, url, summary: `@${invite.created_by} invites you to join ${ws.title} (@${ws.name}) on SubEtha Chat.`,
    workspace: ws.name, name: ws.title, description: ws.description, invited_by: invite.created_by, role: invite.role, kind: invite.kind as ChatMemberKind,
    credit_usd_micros: 0, expires: invite.expires, expires_at: invite.expires ? new Date(invite.expires * 1000).toISOString() : null, uses_left: invite.max_uses === null ? null : invite.max_uses - invite.uses,
    member_count: ws.members.length, opt_ins: optIns(ws, null), join: { method: "POST", url, new_account: {}, existing_account: {} }, next: {},
  };
}

function addMember(ws: DemoWorkspace, m: Omit<ChatMember, "joined_at">): ChatMember {
  const member = { ...m, joined_at: Date.now() };
  ws.members.push(member);
  for (const r of ws.rooms) if (r.id === "c_general") r.members[m.account] = member.joined_at;
  return member;
}

export function joinWorkspace(relay: DemoRelay, account: string | null, name: string, code: string, o: { handle?: unknown; name?: unknown; agent?: unknown; accept?: unknown }): ChatMember {
  const { ws, invite } = openInvite(relay, name.replace(/^@/, ""), code);
  if (!account) throw new RelayError("unauthorized", "the demo has one account, which is signed in");
  const already = ws.members.find((m) => m.account === account);
  if (already) return already;
  const handle = typeof o.handle === "string" && o.handle ? o.handle : relay.state.me.handle;
  if (ws.members.some((m) => m.handle === handle)) throw new RelayError("conflict", `@${handle} is taken in @${ws.name}`);
  acceptToJoin(ws, null, account, o.accept as string[] | undefined);
  invite.uses++;
  const member = addMember(ws, { account, handle, name: typeof o.name === "string" ? o.name : null, agent: typeof o.agent === "string" ? o.agent : null, role: invite.role as ChatRole, kind: invite.kind as ChatMemberKind, invited_by: invite.created_by });
  for (const r of ws.rooms) if (isChannel(r) && !r.private) r.last_read = r.messages.at(-3)?.id ?? null;
  return member;
}

export const joinWithLink = (relay: DemoRelay, account: string | null, name: string, code: string, o: Record<string, unknown>): ChatLinkJoin => ({ member: joinWorkspace(relay, account, name, code, o), credit_usd_micros: 0, links: {} });
