// Sign in with devicebasedauth.org.
import { $, session, store } from "./dom.js";

// The session is an admin API token that expires in 30 days. The state is kept in this tab, so a
// link carrying someone else's code and state can't sign this browser in to their account.
const DBA_SIGNIN_STATE = "subetha.dbaSigninState";
export async function finishDbaSignin(hash) {
  history.replaceState(null, "", location.pathname);
  const say = (t) => { $("dbaSigninMsg").textContent = t; };
  const expected = session(DBA_SIGNIN_STATE);
  session(DBA_SIGNIN_STATE, null);
  if (!expected || expected !== hash.get("state")) { say("That sign-in didn't start in this tab. Sign in again."); return; }
  const body = hash.get("error") ? { state: hash.get("state"), error: hash.get("error") } : { state: hash.get("state"), code: hash.get("code") };
  const r = await fetch("/v1/dba/signin/finish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { say(`${j.error ?? "error"}: ${j.message ?? r.status}`); return; }
  if (j.choice_required) { askFirst({ who: `devicebasedauth.org account ${j.dba_account}`, create: () => createFromTicket(j.ticket) }); return; }
  store("subetha.token", j.token);
}

// ---------- a sign-in that opens no account yet ----------
// Someone with an account under another sign-in must not get a second one by accident, so nothing
// is created until they say they are new here.
let pending = null;
/** True while the page is asking, so the sign-in form stays out of the way. */
export const choosing = () => pending !== null;
/** Asks before creating an account. `who` names the sign-in; `create` runs if the person is new. */
export function askFirst(choice) {
  pending = choice;
  $("choiceWho").textContent = `You signed in with ${choice.who}. It doesn't open an account here yet.`;
  $("choiceMsg").textContent = "";
  show("choice");
}
function show(section) {
  for (const id of ["signin", "create", "choice", "existing"]) $(id).hidden = id !== section;
}
/** How to reach the account someone already has, from the sign-in or account they are in now. */
export function showExisting(who, { retry, back }) {
  $("existingWho").textContent = `Now signed in with ${who}.`;
  $("existingRetry").onclick = retry;
  $("existingBack").onclick = back;
  show("existing");
}
async function createFromTicket(ticket) {
  const r = await fetch("/v1/dba/signin/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message ?? `Could not create the account (${r.status})`);
  store("subetha.token", j.token);
  location.reload();
}
$("choiceNew").onclick = async () => {
  $("choiceNew").disabled = true;
  try { await pending.create(); } catch (e) { $("choiceMsg").textContent = `${e.message}. Reload to sign in again.`; }
  finally { $("choiceNew").disabled = false; }
};
$("choiceExisting").onclick = () => showExisting(pending.who, {
  retry: pending.leave ?? (() => location.reload()),
  back: () => show("choice"),
});
$("dbaSignin").onclick = async () => {
  $("dbaSignin").disabled = true;
  $("dbaSigninMsg").textContent = "";
  try {
    const r = await fetch("/v1/dba/signin/start", { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message ?? `Sign-in failed (${r.status})`);
    const state = new URL(j.url).searchParams.get("state");
    if (!state || session(DBA_SIGNIN_STATE, state) !== state) throw new Error("Allow session storage in this browser to sign in.");
    location.assign(j.url);
  } catch (e) {
    $("dbaSigninMsg").textContent = e.message || "Could not start signing in. Please try again.";
  } finally {
    $("dbaSignin").disabled = false;
  }
};
