// Signing in and out: the clients, Clerk and devicebasedauth.org sessions, and the first load.
import { batch } from "@preact/signals";
import { enterBrowserAccount, leaveBrowserAccount, SubEtha } from "@subetha/sdk";
import { initClerk, loadBrowserDeviceKey } from "../auth.ts";
import { onRelay, relayOrigin, relayUrl } from "../relay.ts";
import { parseRoute } from "../route.ts";
import { crypts } from "./e2ee.ts";
import { closeLive } from "./live.ts";
import { flushOutbox } from "./messages.ts";
import { applyRoute } from "./navigation.ts";
import { RETURN_KEY, TOKEN_KEY, type WorkspaceEntry, booting, browserDevice, chat, clerkError, clerkInstance, clerkRestricted, fail, me, needsCredit, online, outbox, relay, route, say, setClients, store, token, workspaces } from "./state.ts";

export async function start() {
  addEventListener("popstate", () => void applyRoute(parseRoute(location.pathname, location.search)));
  addEventListener("online", () => { online.value = true; void flushOutbox(); });
  addEventListener("offline", () => { online.value = false; });
  browserDevice.value = await loadBrowserDeviceKey();
  try {
    if (token.value) {
      await connect(token.value);
    } else if (onRelay) {
      const ck = await initClerk(() => { if (!token.value) location.reload(); });
      clerkInstance.value = ck.clerk;
      clerkRestricted.value = ck.restricted;
      clerkError.value = ck.error ?? null;
      if (ck.clerk?.session) {
        const jwt = await ck.clerk.session.getToken();
        if (jwt) await connect(() => ck.clerk?.session?.getToken() ?? Promise.resolve(null));
      }
    }
  } finally {
    booting.value = false;
  }
  await applyRoute(parseRoute(location.pathname, location.search));
  if (online.value && outbox.value.length && chat) void flushOutbox();
}

export async function connect(t: string | (() => Promise<string | null>)): Promise<boolean> {
  const relayClient = new SubEtha({ baseUrl: relayOrigin, token: t, ...(browserDevice.value ? { deviceKey: browserDevice.value } : {}) });
  const chatApi = setClients(relayClient)!;
  crypts.clear();
  try {
    const a = await relayClient.account();
    if (await enterBrowserAccount(a.id)) { location.reload(); return false; }
    // SubEtha is prepaid: an account with no credit can sign in, but chat answers 402 until it tops up.
    let list: { workspaces: WorkspaceEntry[] } = { workspaces: [] };
    try {
      list = await chatApi.workspaces();
      needsCredit.value = false;
    } catch (e) {
      if ((e as { status?: number }).status !== 402) throw e;
      needsCredit.value = true;
    }
    batch(() => {
      me.value = { id: a.id, handle: a.handle, former_handle: a.former_handle, other_handles: a.other_handles };
      workspaces.value = list.workspaces;
    });
    return true;
  } catch (e) {
    setClients(null);
    me.value = null;
    if ((e as { status?: number }).status === 401) {
      if (typeof t === "string") {
        store(TOKEN_KEY, null);
        token.value = null;
        say("That token wasn't accepted. Sign in again.", true);
      }
    } else fail(e);
    return false;
  }
}

export async function signIn(t: string) {
  t = t.trim();
  if (!t) return;
  store(TOKEN_KEY, t);
  token.value = t;
  if (await connect(t)) await applyRoute(route.value, true);
}

/** Signs out of this browser, then reloads: nothing of the account stays in memory. */
export async function signOut() {
  closeLive();
  await leaveBrowserAccount(relay());
  store(TOKEN_KEY, null);
  // Reloading before its server has ended the session would sign straight back in.
  try { await clerkInstance.value?.signOut(() => {}); }
  catch { say("Signing out didn't go through, so you are still signed in with Google or GitHub. Check the connection and try again.", true); return; }
  location.reload();
}

/**
 * Hands sign-in to the console (devicebasedauth.org, or a token), which sends people back here. Only
 * where the relay serves this page: it works by the two sharing storage (CHAT_ORIGIN_PLAN.md §3).
 */
export function signInWithConsole() {
  try { sessionStorage.setItem(RETURN_KEY, location.pathname + location.search); } catch { /* ignore */ }
  location.assign(relayUrl("/console/"));
}
