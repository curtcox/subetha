// Sign in with devicebasedauth.org.
import { $, errorMessage, session, store } from "./dom.js";
import { problem, step } from "./report.js";

// The session is an admin API token that expires in 30 days. The state is kept in this tab, so a
// link carrying someone else's code and state can't sign this browser in to their account.
const DBA_SIGNIN_STATE = "subetha.dbaSigninState";
/** @param {URLSearchParams} hash */
export async function finishDbaSignin(hash) {
  history.replaceState(null, "", location.pathname);
  /** @param {string} t */
  const say = (t) => { $("dbaSigninMsg").textContent = t; };
  const expected = session(DBA_SIGNIN_STATE);
  session(DBA_SIGNIN_STATE, null);
  step("came back from devicebasedauth.org", { approved: !hash.get("error"), this_tab: !!expected && expected === hash.get("state") });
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
/** @type {{ who: string; create: () => Promise<void>; leave?: () => unknown } | null} */
let pending = null;
/** True while the page is asking, so the sign-in form stays out of the way. */
export const choosing = () => pending !== null;
/** Asks before creating an account. `who` names the sign-in; `create` runs if the person is new.
 *  @param {{ who: string; create: () => Promise<void>; leave?: () => unknown }} choice */
export function askFirst(choice) {
  pending = choice;
  $("choiceWho").textContent = `You signed in with ${choice.who}. It doesn't open an account here yet.`;
  $("choiceMsg").textContent = "";
  step("asked: new, or already has an account");
  show("choice");
}
/** @param {string} section */
function show(section) {
  for (const id of ["signin", "create", "choice", "existing"]) $(id).hidden = id !== section;
}
/** How to reach the account someone already has, from the sign-in or account they are in now.
 *  @param {string} who @param {{ retry: () => unknown; back: () => unknown }} actions */
export function showExisting(who, { retry, back }) {
  $("existingWho").textContent = `Now signed in with ${who}.`;
  $("existingRetry").onclick = retry;
  $("existingBack").onclick = back;
  show("existing");
}
/** @param {string} ticket */
async function createFromTicket(ticket) {
  const r = await fetch("/v1/dba/signin/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message ?? `Could not create the account (${r.status})`);
  store("subetha.token", j.token);
  location.reload();
}
$("choiceNew").onclick = async () => {
  if (!pending) return;
  $("choiceNew").disabled = true;
  try { await pending.create(); } catch (e) { $("choiceMsg").textContent = `${errorMessage(e)}. Reload to sign in again.`; problem("could not create the account", e); }
  finally { $("choiceNew").disabled = false; }
};
$("choiceExisting").onclick = () => {
  if (!pending) return;
  showExisting(pending.who, {
    retry: pending.leave ?? (() => location.reload()),
    back: () => show("choice"),
  });
};
/**
 * Goes to devicebasedauth.org to sign in. With `other`, it first offers the account of a device the
 * person already has (OpenID Connect's prompt=select_account), whatever account this browser is in.
 * @param {{ other: boolean }} opts
 */
async function startDbaSignin({ other }) {
  const buttons = ["dbaSignin", "signinOther", "existingOther"].map($);
  /** @param {string} t */
  const say = (t) => { for (const id of ["dbaSigninMsg", "existingMsg"]) $(id).textContent = t; };
  for (const b of buttons) b.disabled = true;
  say("");
  try {
    const r = await fetch("/v1/dba/signin/start", { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message ?? `Sign-in failed (${r.status})`);
    const url = new URL(j.url);
    const oauthState = url.searchParams.get("state");
    if (!oauthState || session(DBA_SIGNIN_STATE, oauthState) !== oauthState) throw new Error("Allow session storage in this browser to sign in.");
    if (other) url.searchParams.set("prompt", "select_account");
    location.assign(url.href);
  } catch (e) {
    say(errorMessage(e) || "Could not start signing in. Please try again.");
    problem("could not start signing in", e);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
}
$("dbaSignin").onclick = () => startDbaSignin({ other: false });
$("signinOther").onclick = () => startDbaSignin({ other: true });
$("existingOther").onclick = () => startDbaSignin({ other: true });
