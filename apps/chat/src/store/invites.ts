// Invite links (spec/chat.md §3.2): making, listing and accepting them.
import { batch, signal } from "@preact/signals";
import { SubEtha } from "@subetha/sdk";
import { ChatClient, type ChatInvite, type ChatInvitePreview, type ChatRole } from "@subetha/sdk/chat";
import { relayOrigin, relayUrl } from "../relay.ts";
import { navigate } from "./navigation.ts";
import { signInAsNewAccount } from "./session.ts";
import { api, chat, fail, needsCredit, pendingOptIns, say, workspace } from "./state.ts";
import { refreshWorkspace, refreshWorkspaces } from "./uploads.ts";

export interface InviteOptions { role: ChatRole; kind: "human" | "agent" | "bot"; max_uses: number | null; expires_in_s: number }

/** Makes an invite and returns it with its link (`url`), or null after saying why it failed. */
export async function createInvite(o: InviteOptions): Promise<(ChatInvite & { url: string }) | null> {
  const w = workspace.value;
  if (!w) return null;
  try {
    const inv = await api().invite(w.ws, { role: o.role, kind: o.kind, expires_in_s: o.expires_in_s, ...(o.max_uses !== null ? { max_uses: o.max_uses } : {}) });
    void loadInvites();
    return inv;
  } catch (e) { fail(e); return null; }
}

/** Opens the console to make an invite with credit, which spends money and so isn't chat's to make (apps/site/public/console/chat-invite.js). */
export function createCreditInvite(o: InviteOptions & { credit_usd: number }) {
  const w = workspace.value;
  if (!w) return;
  window.open(relayUrl(`/console/#${new URLSearchParams({ "chat-invite": w.ws, role: o.role, kind: o.kind, uses: String(o.max_uses ?? ""), expires: String(o.expires_in_s), credit: String(o.credit_usd) })}`), "_blank", "noopener");
  addEventListener("focus", () => void loadInvites(), { once: true });
}

/** Invites in the open workspace (all of them for admins, your own for members). */
export const invites = signal<ChatInvite[] | null>(null);
export async function loadInvites() {
  const w = workspace.value;
  if (!w) return;
  try { invites.value = (await api().invites(w.ws)).invites; } catch (e) { fail(e); }
}
export async function revokeInvite(id: string) {
  const w = workspace.value;
  if (!w) return;
  try {
    const r = await api().revokeInvite(w.ws, id);
    say(r.refunded_usd_micros ? `Revoked; ${usd(r.refunded_usd_micros)} of unclaimed credit is back in your balance.` : "Revoked.");
    await loadInvites();
  } catch (e) { fail(e); }
}

export const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;

/** The invite link being looked at (/join/@ws/<code>), and what the relay says about it. */
export const invite = signal<{ ws: string; code: string; preview: ChatInvitePreview | null; dead: string | null } | null>(null);
/** After joining through a link: where, as whom, the credit it brought, and a new account's token (shown once). */
export const joined = signal<{ ws: string; handle: string; credit: number; token: string | null } | null>(null);

/** A client with no credential: reading an invite, and joining as a new account. */
const anonymous = () => new ChatClient(new SubEtha({ baseUrl: relayOrigin }));

export async function loadInvite(ws: string, code: string) {
  batch(() => { invite.value = { ws, code, preview: null, dead: null }; joined.value = null; pendingOptIns.value = null; });
  try {
    const preview = await anonymous().invitePreview(ws, code);
    invite.value = { ws, code, preview, dead: null };
  } catch (e) {
    const status = (e as { status?: number }).status;
    invite.value = { ws, code, preview: null, dead: status === 404 ? "This invite link doesn't work: it's invalid, used up, revoked or expired. Ask whoever sent it for a new one." : e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Joins through the open invite link: as the signed-in account, or (signed out) as a new account
 * named `handle`, whose token the relay returns once, to be shown and not kept.
 */
export async function joinWithLink(o: { handle?: string; name?: string; agent?: string; accept?: string[] }): Promise<boolean> {
  const inv = invite.value;
  if (!inv) return false;
  try {
    const r = await (chat ?? anonymous()).joinWithLink(inv.ws, inv.code, o);
    if (!r.token && chat) await refreshWorkspaces().catch(() => undefined);
    // Shown before anything else can fail: the relay won't show the token again.
    joined.value = { ws: inv.ws, handle: r.member.handle, credit: r.credit_usd_micros, token: r.token ?? null };
    if (r.token) await signInAsNewAccount(r.token);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

/** Leaves the join page for the workspace just joined. */
export function enterWorkspace(ws: string) {
  batch(() => { joined.value = null; invite.value = null; });
  navigate(needsCredit.value ? { view: "home" } : { view: "workspace", ws });
}

/** The name to create from what someone typed: `#Plans` is `plans`. */
export const channelNameOf = (typed: string) => typed.trim().replace(/^#/, "").toLowerCase();

export async function createChannel(o: { name: string; private: boolean; encrypted?: boolean; description?: string }) {
  const w = workspace.value;
  if (!w) return;
  try {
    const ch = await api().createChannel(w.ws, { name: channelNameOf(o.name), private: o.private || !!o.encrypted, ...(o.encrypted ? { encrypted: true } : {}), ...(o.description ? { description: o.description } : {}) });
    await refreshWorkspace();
    navigate({ view: "room", ws: w.ws, room: { channel: ch.name } });
  } catch (e) { fail(e); }
}
