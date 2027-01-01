// The console is an ordinary SDK client (PLAN §11). This is its entry point: it signs in, shows the
// account, and follows deep links. Each tab and panel is a module that wires its own controls.
import { problem } from "./report.js";
import { continueToApp, endAppSessions, finishAppSignout, noteAppRequest, showAppRequest } from "./app-signin.js";
import { showChatInvite } from "./chat-invite.js";
import { loadClerk, signOutOfClerk } from "./clerk.js";
import { finishDbaLink } from "./devices.js";
import { moveWaits, resumeMove } from "./move.js";
import { $, errorMessage, store } from "./dom.js";
import { slackInstalled } from "./endpoints.js";
import { subscribe } from "./inbox.js";
import { askFirst, choosing, finishDbaSignin, showExisting } from "./signin.js";
import { client, makeClient, showBalance, showWho, state } from "./state.js";
import { showTab } from "./tabs.js";
import "./account.js";
import "./billing.js";
import "./explorer-panel.js";
import "./publish.js";
import "./reports.js";
import "./tokens.js";
import "./topic-policy.js";
import "./topics.js";

async function init() {
  // Process DBA's callback even when Clerk cannot load.
  const hash = new URLSearchParams(location.hash.slice(1));
  noteAppRequest(hash);
  if (hash.has("dba-signin")) await finishDbaSignin(hash).catch(() => {
    $("dbaSigninMsg").textContent = "Could not finish signing in. Please try again.";
  });
  const cfg = await fetch("/v1/config").then((r) => {
    if (!r.ok) throw new Error("configuration unavailable");
    return r.json();
  }).catch(() => {
    $("authMsg").textContent = "Sign-in configuration is unavailable. Reload to try again.";
    return {};
  });
  $("clerkInviteNotice").hidden = !(cfg.clerk_publishable_key && cfg.clerk_signup_mode === "restricted");
  showAppRequest(cfg.apps);
  if (cfg.clerk_publishable_key) await loadClerk(cfg.clerk_publishable_key);
  if (await finishAppSignout(async () => { state.client = await makeClient(); return endSigninHere(); })) return;
  await refresh();
}

async function refresh() {
  state.me = null;
  $("app").hidden = true;
  $("create").hidden = true;
  $("who").textContent = "";
  $("whoDba").hidden = true;
  $("bal").textContent = "";
  $("held").hidden = true;
  state.client = await makeClient();
  $("signin").hidden = !!state.client || choosing();
  $("signout").hidden = !state.client && !state.clerk?.session;
  if (!state.client) {
    // devicebasedauth.org sends people here (#signin=dba, dba-site.json signin_url) when it finds
    // their account isn't linked to one here yet: signing in with it offers to make a linked account.
    if (new URLSearchParams(location.hash.slice(1)).get("signin") === "dba") {
      $("authMsg").textContent = "Sign in with devicebasedauth.org to create a subetha.us account linked to it. Already have an account here with Google or GitHub? Sign in that way under “More ways to sign in”, then link devicebasedauth.org under Devices.";
      $("dbaSignin").focus();
    }
    if (moveWaits()) $("authMsg").textContent = "Sign in to the same account again to go on with the move.";
    if (state.clerk && !state.clerk.session) state.clerk.mountSignIn($("clerk-signin"), { routing: "hash", forceRedirectUrl: "/console/", signUpForceRedirectUrl: "/console/" });
    return;
  }
  try {
    state.me = await state.client.account();
  } catch (e) {
    const code = /** @type {{ code?: string } | null | undefined} */ (e)?.code;
    if (code === "not_found") {
      askFirst({ who: clerkName(), leave: signOut, create: async () => { $("choice").hidden = true; $("create").hidden = false; } });
      return;
    }
    if (code === "unauthorized") {
      store("subetha.token", null);
      state.clerkSessionRejected = true;
      // Without a Google or GitHub session there is nothing to sign out of: the saved token was the sign-in.
      const inClerk = !!state.clerk?.session;
      $("authMsg").textContent = inClerk
        ? "Your session was not accepted. Sign out and sign in again, or use another sign-in method."
        : "The sign-in saved in this browser has ended. Sign in again the way you did before; Google and GitHub are under “More ways to sign in”.";
      if (!inClerk) $("moreSignins").open = true;
      return refresh();
    }
    throw e;
  }
  if (await SubEtha.enterBrowserAccount(state.me.id)) { location.reload(); return; }
  if (await continueToApp()) return;
  // Accounts made by signing in with devicebasedauth.org start without a handle. One whose handle moved
  // to another account can't take a new one: @me/ still means the old one on its devices.
  $("create").hidden = !!(state.me.handle ?? state.me.former_handle);
  $("app").hidden = false;
  showWho(state.me);
  showBalance(state.me);
  const mine = state.me.handle ?? state.me.former_handle, h = mine ? `@${mine}/` : "";
  $("pubTopic").value ||= `${h}test`;
  $("subTopic").value ||= `${h}test`;
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("topic")) { $("subTopic").value = hash.get("topic"); subscribe(); }
  routeHash(hash);
}

$("tokenBtn").onclick = () => { store("subetha.token", $("tokenInput").value.trim()); location.reload(); };
/** The Google or GitHub sign-in, by its email address when Clerk gives one. */
const clerkName = () => {
  const email = state.clerk?.user?.primaryEmailAddress?.emailAddress;
  return `your Google or GitHub sign-in${email ? ` (${email})` : ""}`;
};
$("createExisting").onclick = () => {
  const inAccount = !!state.me;
  $("app").hidden = true;
  showExisting(inAccount ? `account ${state.me.id}, which has no handle and can be left alone` : clerkName(), {
    retry: signOut,
    back: () => { $("existing").hidden = true; $("create").hidden = false; $("app").hidden = !inAccount; },
  });
};
$("signout").onclick = signOut;
async function signOut() {
  $("signout").disabled = true;
  await endSigninHere();
  location.reload();
}
/** Ends the sign-in in this browser, and the apps signed in with it; false when it is still there. */
async function endSigninHere() {
  await endAppSessions(state.client);
  await SubEtha.leaveBrowserAccount(state.client);
  store("subetha.token", null);
  const ended = await signOutOfClerk();
  if (!ended) alert("Signing out didn't go through, so you are still signed in with Google or GitHub. Check the connection and try again.");
  return ended;
}
$("createBtn").onclick = async () => {
  const handle = $("handleInput").value.trim();
  if (!handle) { $("createMsg").textContent = "Choose a handle to continue."; return; }
  $("createBtn").disabled = true;
  $("createMsg").textContent = "";
  try {
    await (state.me ? client().request("PATCH", "/v1/account", { handle }) : client().request("POST", "/v1/account", { handle }));
    await refresh();
  } catch (e) {
    $("createMsg").textContent = errorMessage(e);
    problem("could not set the handle", e);
  } finally {
    $("createBtn").disabled = false;
  }
};

/** Deep links: #tab=…, #topic=…, #dba-callback (devicebasedauth.org linking), #dba-confirm (signing in again to move topics), #signin=dba (from devicebasedauth.org), #device, #slack=installed (Slack OAuth), #topup=ok (Stripe), #chat-invite=… (chat-invite.js). #app=… and #signout=… come from apps (app-signin.js).
 *  @param {URLSearchParams} hash */
function routeHash(hash) {
  // Already signed in: linking devicebasedauth.org is under Devices.
  if (hash.get("signin") === "dba") { showTab("devices"); return; }
  if (hash.has("dba-callback")) {
    showTab("devices");
    // The one-time code leaves the address bar (and history) before anything else happens.
    history.replaceState(null, "", "#tab=devices");
    finishDbaLink(hash.get("code"), hash.get("state"), hash.get("error"));
    return;
  }
  if (hash.has("dba-confirm")) {
    history.replaceState(null, "", "#tab=audit");
    resumeMove(hash);
    return;
  }
  if (hash.has("device")) { showTab("devices"); return; }
  if (hash.has("chat-invite")) {
    history.replaceState(null, "", location.pathname);
    showChatInvite(hash);
    return;
  }
  if (hash.get("slack") === "installed") {
    slackInstalled(hash.get("team"), hash.get("team_id"));
  }
  const tab = hash.get("tab");
  if (tab) showTab(tab);
  resumeMove(null);
}

init().catch((e) => {
  console.error(e);
  $("signin").hidden = false;
  $("authMsg").textContent = errorMessage(e) || "Could not load the console. Reload to try again.";
});
