// An invite to a chat workspace that carries credit. That spends the account's money, which a chat session
// can't, so chat sends people here with what they chose (apps/chat/src/store/invites.ts).
import { $, errorText } from "./dom.js";
import { client } from "./state.js";

const MINUTE = 60, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
/** @param {number} n @param {string} unit */
const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
/** @param {number} s */
const lasts = (s) => (s % DAY === 0 ? count(s / DAY, "day") : s % HOUR === 0 ? count(s / HOUR, "hour") : count(Math.ceil(s / MINUTE), "minute"));
/** @param {number} n */
const dollars = (n) => `$${n.toFixed(2)}`;

/** Shows the invite that `#chat-invite=<workspace>&…` describes. Nothing is made until the button. @param {URLSearchParams} hash */
export function showChatInvite(hash) {
  const ws = hash.get("chat-invite") ?? "", role = hash.get("role") ?? "member", kind = hash.get("kind") ?? "human";
  const uses = Number(hash.get("uses")), expires = Number(hash.get("expires")), credit = Number(hash.get("credit"));
  const ok = /^[a-z0-9-]{1,39}$/.test(ws) && /^[a-z]{1,10}$/.test(role) && ["human", "agent", "bot"].includes(kind) && Number.isInteger(uses) && uses > 0 && Number.isInteger(expires) && expires > 0 && credit > 0;
  $("chatInvite").hidden = false;
  $("chatInviteMade").hidden = true;
  $("chatInviteBtn").hidden = !ok;
  $("chatInviteMsg").textContent = "";
  $("chatInviteTitle").textContent = ok ? `Invite people to @${ws} with credit` : "This invite can't be made";
  $("chatInviteText").textContent = ok
    ? `For ${uses === 1 ? "1 person" : `up to ${uses} people`}${kind === "human" ? "" : " running AI agents"}, joining as ${role}. Each gets ${dollars(credit)}, so ${dollars(credit * uses)} comes out of your balance now. The link works for ${lasts(expires)}. What nobody claims comes back when it expires or you revoke it.`
    : "The link that brought you here is incomplete. Go back to SubEtha Chat and make the invite again.";
  $("chatInviteBtn").onclick = async () => {
    $("chatInviteBtn").disabled = true;
    $("chatInviteMsg").textContent = "";
    try {
      const made = await client().request("POST", `/v1/chat/${ws}/invites`, { role, kind, max_uses: uses, expires_in_s: expires, credit_usd: credit });
      $("chatInviteUrl").value = made.url;
      $("chatInviteMade").hidden = false;
      $("chatInviteBtn").hidden = true;
    } catch (e) { $("chatInviteMsg").textContent = errorText(e); }
    finally { $("chatInviteBtn").disabled = false; }
  };
}
$("chatInviteCopy").onclick = async () => {
  try { await navigator.clipboard.writeText($("chatInviteUrl").value); $("chatInviteMsg").textContent = "Copied."; }
  catch { $("chatInviteUrl").select(); }
};
