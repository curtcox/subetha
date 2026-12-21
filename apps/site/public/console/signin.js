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
  store("subetha.token", j.token);
}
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
