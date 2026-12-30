// Google and GitHub sign-ins, through Clerk: loading its scripts, and which of them open this account.
import { $, errorText, load, when } from "./dom.js";
import { esc } from "./html.js";
import { client, state } from "./state.js";

/** Loads Clerk's scripts from the domain in its publishable key. @param {string} key */
export async function loadClerk(key) {
  try {
    const host = atob(key.split("_")[2] ?? "").replace(/\$$/, "");
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host)) throw new Error("invalid Clerk domain");
    /** @param {string} src @param {string} [publishableKey] @returns {Promise<void>} */
    const script = (src, publishableKey) => new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.async = true;
      s.crossOrigin = "anonymous";
      if (publishableKey) s.setAttribute("data-clerk-publishable-key", publishableKey);
      const timer = setTimeout(() => reject(new Error("Clerk script timed out")), 15_000);
      s.onload = () => { clearTimeout(timer); resolve(); };
      s.onerror = () => { clearTimeout(timer); reject(new Error("Clerk script unavailable")); };
      document.head.appendChild(s);
    });
    await Promise.all([
      script(`https://${host}/npm/@clerk/ui@1/dist/ui.browser.js`),
      script(`https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, key),
    ]);
    await window.Clerk.load({ ui: { ClerkUI: window.__internal_ClerkUICtor },
      signInFallbackRedirectUrl: "/console/", signUpFallbackRedirectUrl: "/console/" });
    state.clerk = window.Clerk;
    // Refresh on sign-in, sign-out and organization switches. A reload also clears the
    // previous account's streams and rendered data. JWT renewal keeps the same session.
    let identity = `${state.clerk.session?.id ?? ""}:${state.clerk.organization?.id ?? ""}`;
    state.clerk.addListener((/** @type {{ session?: any; organization?: any }} */ { session, organization }) => {
      // Undefined is a change under way: Clerk reports it before asking its server to end the
      // session, and a reload now would cancel that request and leave the person signed in.
      if (session === undefined) return;
      const next = `${session?.id ?? ""}:${organization?.id ?? ""}`;
      if (next === identity) return;
      identity = next;
      if (!load("subetha.token")) location.reload();
      else loadClerkLink();
    });
  } catch {
    $("authMsg").textContent = "Clerk sign-in is unavailable. Reload to try again, or sign in with devicebasedauth.org.";
  }
}

/** Ends the Clerk session, if there is one; false when its server still has it (Clerk swallows network errors). */
export async function signOutOfClerk() {
  if (!state.clerk) return true;
  // The callback replaces Clerk's own navigation; the caller reloads.
  try { await state.clerk.signOut(() => {}); } catch { return false; }
  return !state.clerk.client?.signedInSessions?.length;
}

/** A new Google or GitHub sign-in in this browser, which proves who is there; the console then opens the tab. @param {string} tab */
export async function signInAgainWithClerk(tab) {
  if (!state.clerk) throw new Error("sign in with Google or GitHub is unavailable; reload to try again");
  const back = `${location.origin}/console/#tab=${tab}`;
  if (state.clerk.session && !(await signOutOfClerk())) throw new Error("signing out didn't go through; try again");
  // Signed in with nothing else, this page is now signed out: loaded again, it asks for the sign-in itself.
  if (!load("subetha.token")) { location.reload(); return; }
  state.clerk.openSignIn({ forceRedirectUrl: back, signUpForceRedirectUrl: back });
}

/** The ids of the sign-ins this account has. @type {Set<string>} */
let signinsHere = new Set();
export async function loadClerkLink() {
  $("clerkLinkCard").hidden = !state.clerk;
  if (!state.clerk || !state.client) return;
  try {
    const link = await state.client.request("GET", "/v1/clerk/link");
    signinsHere = new Set(link.signins.map((/** @type {any} */ s) => s.id));
    const here = state.clerk.user?.id, added = signinsHere.has(here);
    $("clerkSignins").innerHTML = link.signins.map((/** @type {any} */ s) => `<li>${esc(s.name ?? s.id)} <span class="muted">added ${esc(when(s.added_at))}</span> ${s.current ? '<span class="muted">(signed in with it now)</span>' : `<button class="secondary" data-signin="${esc(s.id)}">Remove</button>`}</li>`).join("");
    $("clerkLinkStatus").textContent = !link.linked ? "None yet." : !here ? "" : added ? "The sign-in this browser is using is added." : `This browser is signed in as ${signinName()}, which isn't added yet.`;
    $("clerkLinkBtn").textContent = here && !added ? "Add this sign-in" : "Add a Google or GitHub sign-in";
  } catch (e) { $("clerkLinkMsg").textContent = errorText(e); }
}

/** @type {Record<string, string>} */
const SIGNIN_PROVIDERS = { google: "Google", github: "GitHub" };
/** What tells this browser's sign-in apart in the list: "GitHub (me@example.com)". */
function signinName() {
  const user = state.clerk.user, provider = user?.externalAccounts?.[0]?.provider?.replace(/^oauth_/, "");
  const kind = (provider && SIGNIN_PROVIDERS[provider]) ?? "Sign-in", who = user?.primaryEmailAddress?.emailAddress ?? user?.username;
  return who ? `${kind} (${who})` : kind;
}

$("clerkSignins").onclick = async (/** @type {MouseEvent} */ ev) => {
  const id = /** @type {HTMLElement | null} */ (/** @type {Element | null} */ (ev.target)?.closest("[data-signin]"))?.dataset.signin;
  if (!id || !confirm("Remove this sign-in? It no longer opens this account, on any device.")) return;
  try {
    await client().request("DELETE", `/v1/clerk/link/${encodeURIComponent(id)}`);
    $("clerkLinkMsg").textContent = "Removed.";
  } catch (e) { $("clerkLinkMsg").textContent = errorText(e); }
  await loadClerkLink();
};
$("clerkLinkBtn").onclick = async () => {
  $("clerkLinkMsg").textContent = "";
  try {
    if (!load("subetha.token")) {
      $("clerkLinkMsg").textContent = "You are signed in here with the one you have. To add another, link devicebasedauth.org below, sign in with that, and add it from there.";
      return;
    }
    // One sign-in at a time in a browser: the one that is added makes way for the next.
    if (state.clerk.session && signinsHere.has(state.clerk.user?.id)) await signOutOfClerk();
    if (!state.clerk.session) {
      state.clerk.openSignIn({ forceRedirectUrl: `${location.origin}/console/#tab=devices`, signUpForceRedirectUrl: `${location.origin}/console/#tab=devices` });
      return;
    }
    $("clerkLinkBtn").disabled = true;
    const token = await state.clerk.session.getToken();
    await client().request("POST", "/v1/clerk/link", { clerk_session_token: token, name: signinName() });
    $("clerkLinkMsg").textContent = "Added. It opens this account on any device.";
    await loadClerkLink();
  } catch (e) { $("clerkLinkMsg").textContent = errorText(e); }
  finally { $("clerkLinkBtn").disabled = false; }
};
