// Signing in to an app of this relay, such as SubEtha Chat (docs/tokens.md "App sessions"). The app sends
// people here; once they are signed in, they go back with a one-time code for a session of its own. The
// app's part is sdk/js/src/app-signin.ts.
import { $, errorMessage, load, session, store } from "./dom.js";
import { problem, step } from "./report.js";
import { client } from "./state.js";

// What the app asked for waits in this tab, since signing in can leave the page.
const REQUEST = "subetha.console.appRequest";
const SIGNOUT = "subetha.console.appSignout";
const WAITS_MS = 30 * 60_000;
// The app sessions opened from this browser, which signing out here ends. An API token can be in use in
// several browsers, so only this list says which sessions are this one's.
const SESSIONS = "subetha.appSessions";
/** @returns {string[]} */
const sessionsHere = () => { try { return JSON.parse(load(SESSIONS) ?? "[]"); } catch { return []; } };

/** @type {{ id: string; name: string; url: string }[]} */
let apps = [];
/** @param {string} id */
const appOf = (id) => apps.find((a) => a.id === id);
/** @param {string} text */
function say(text) { $("appRequest").textContent = text; $("appRequest").hidden = !text; }

/** Keeps what the address asks for, and takes it out of the address. @param {URLSearchParams} hash */
export function noteAppRequest(hash) {
  const [app, state, challenge, signout] = ["app", "state", "challenge", "signout"].map((k) => hash.get(k));
  if (!app || !(signout || (state && challenge))) return;
  if (signout) session(SIGNOUT, JSON.stringify({ app, id: signout }));
  else session(REQUEST, JSON.stringify({ app, state, challenge, until: Date.now() + WAITS_MS }));
  history.replaceState(null, "", location.pathname);
}

/** @returns {{ app: string; state: string; challenge: string; until: number } | null} */
function request() {
  const r = JSON.parse(session(REQUEST) ?? "null");
  if (r && r.until > Date.now()) return r;
  session(REQUEST, null);
  return null;
}

/** Says which app is waiting for the sign-in. @param {{ id: string; name: string; url: string }[] | undefined} configured */
export function showAppRequest(configured) {
  apps = configured ?? [];
  const r = request();
  if (!r) return;
  const app = appOf(r.app);
  if (app) { say(`Sign in to continue to ${app.name}.`); step("signing in for an app", { app: r.app }); }
  else { session(REQUEST, null); say("An app sent you here to sign in, but this relay doesn't know it."); }
}

/** Signed in: goes back to the app that is waiting, if there is one. True when this page is being left. */
export async function continueToApp() {
  const r = request(), name = r && appOf(r.app)?.name;
  if (!r) return false;
  session(REQUEST, null);
  say(`Signing in to ${name}…`);
  try {
    const made = await client().createAppSessionCode(r.app, r.challenge);
    store(SESSIONS, JSON.stringify([...sessionsHere(), made.session].slice(-20)));
    location.replace(`${made.url}#${new URLSearchParams({ session: "1", code: made.code, state: r.state })}`);
    return true;
  } catch (e) {
    say(`Could not sign in to ${name}: ${errorMessage(e)}`);
    problem("could not sign in to an app", e);
    return false;
  }
}

/** Ends the app sessions opened from this browser, while the sign-in still works. @param {ConsoleClient | null} signedIn */
export async function endAppSessions(signedIn) {
  // Most have ended with the sign-in already; the rest expire by themselves if this can't reach the relay.
  if (signedIn) await Promise.allSettled(sessionsHere().map((id) => signedIn.revokeToken(id)));
  store(SESSIONS, null);
}

/**
 * Someone who signed out of an app signs out here too, if the app's session came from this browser, and
 * goes back to it. Any other link only leads to the app. True when this page is being left.
 * @param {() => Promise<boolean>} signOut ends the sign-in here; false when it couldn't
 */
export async function finishAppSignout(signOut) {
  const r = JSON.parse(session(SIGNOUT) ?? "null");
  if (!r) return false;
  const ended = !sessionsHere().includes(r.id) || (await signOut());
  // Kept until now, in case ending a Google or GitHub session reloads the page first.
  session(SIGNOUT, null);
  const app = appOf(r.app);
  if (!ended || !app) return false;
  location.replace(app.url);
  return true;
}
