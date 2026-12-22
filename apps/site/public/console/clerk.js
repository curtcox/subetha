// Clerk sign-in: loading its scripts, and linking a Clerk sign-in to this account.
import { $, load } from "./dom.js";
import { state } from "./state.js";

/** Loads Clerk's scripts from the domain in its publishable key. */
export async function loadClerk(key) {
  try {
    const host = atob(key.split("_")[2]).replace(/\$$/, "");
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host)) throw new Error("invalid Clerk domain");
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
    state.clerk.addListener(({ session, organization }) => {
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

export async function loadClerkLink() {
  $("clerkLinkCard").hidden = !state.clerk;
  if (!state.clerk || !state.client) return;
  try {
    const link = await state.client.request("GET", "/v1/clerk/link");
    $("clerkLinkStatus").textContent = link.linked ? "Clerk is linked to this account." : "Clerk is not linked yet.";
    $("clerkLinkBtn").hidden = link.linked;
    $("clerkLinkBtn").textContent = state.clerk.session ? "Link this Clerk sign-in" : "Sign in with Clerk to link";
  } catch (e) { $("clerkLinkMsg").textContent = e.message; }
}
$("clerkLinkBtn").onclick = async () => {
  $("clerkLinkMsg").textContent = "";
  try {
    if (!state.clerk.session) {
      state.clerk.openSignIn({ forceRedirectUrl: `${location.origin}/console/#tab=devices`, signUpForceRedirectUrl: `${location.origin}/console/#tab=devices` });
      return;
    }
    $("clerkLinkBtn").disabled = true;
    const token = await state.clerk.session.getToken();
    await state.client.request("POST", "/v1/clerk/link", { clerk_session_token: token });
    $("clerkLinkMsg").textContent = "Linked. You can now use either sign-in method for this account.";
    await loadClerkLink();
  } catch (e) { $("clerkLinkMsg").textContent = e.message; }
  finally { $("clerkLinkBtn").disabled = false; }
};
