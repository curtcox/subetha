// Signing in and out: chat's own session, which the console opens (CHAT_ORIGIN_PLAN.md §3), and the first load.
import { batch } from "@preact/signals";
import { appSigninKeys, appSignoutUrl, enterBrowserAccount, finishAppSignin, leaveBrowserAccount, startAppSignin, SubEtha } from "@subetha/sdk";
import { loadBrowserDeviceKey } from "../auth.ts";
import { onRelay, relayOrigin } from "../relay.ts";
import { parseRoute } from "../route.ts";
import { crypts } from "./e2ee.ts";
import { closeLive } from "./live.ts";
import { flushOutbox } from "./messages.ts";
import { applyRoute } from "./navigation.ts";
import { TOKEN_KEY, type WorkspaceEntry, booting, browserDevice, chat, fail, me, needsCredit, online, outbox, relay, say, setClients, store, token, workspaces } from "./state.ts";

/** Which app this page is in the relay's configuration (workers/api/src/chat/profile.ts). */
const APP = onRelay ? "chat" : "chat-site";

function keepSession(t: string | null) {
  store(TOKEN_KEY, t);
  token.value = t;
}

export async function start() {
  // A static host may write the "@" of a link as "%40" (Cloudflare's does).
  const tidy = location.pathname.replace(/^\/(chat|join)\/%40/, "/$1/@");
  if (tidy !== location.pathname) history.replaceState(null, "", tidy + location.search + location.hash);
  addEventListener("popstate", () => void applyRoute(parseRoute(location.pathname, location.search)));
  addEventListener("online", () => { online.value = true; void flushOutbox(); });
  addEventListener("offline", () => { online.value = false; });
  browserDevice.value = await loadBrowserDeviceKey();
  try {
    // Back from the console: to the page the sign-in began on.
    const signedIn = await finishAppSignin({ relay: relayOrigin });
    if (signedIn) {
      keepSession(signedIn.session.token);
      history.replaceState(null, "", signedIn.back);
    }
  } catch (e) { fail(e); }
  try {
    if (token.value) await connect(token.value);
  } finally {
    booting.value = false;
  }
  await applyRoute(parseRoute(location.pathname, location.search));
  if (online.value && outbox.value.length && chat) void flushOutbox();
}

async function connect(t: string): Promise<boolean> {
  const relayClient = new SubEtha({ baseUrl: relayOrigin, token: t, ...(browserDevice.value ? { deviceKey: browserDevice.value } : {}) });
  const chatApi = setClients(relayClient)!;
  crypts.clear();
  try {
    const { account } = await relayClient.appSession();
    if (await enterBrowserAccount(account.id)) { location.reload(); return false; }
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
      me.value = account;
      workspaces.value = list.workspaces;
    });
    return true;
  } catch (e) {
    setClients(null);
    me.value = null;
    if ((e as { status?: number }).status === 401) {
      keepSession(null);
      say("Your sign-in here has ended. Sign in again.", true);
    } else fail(e);
    return false;
  }
}

/**
 * Signs in with a new account's own token, which chat doesn't keep: only a session made with it, limited
 * as one from the console is.
 */
export async function signInAsNewAccount(accountToken: string): Promise<void> {
  const { verifier, challenge } = await appSigninKeys();
  const { code } = await new SubEtha({ baseUrl: relayOrigin, token: accountToken }).createAppSessionCode(APP, challenge);
  const session = await new SubEtha({ baseUrl: relayOrigin }).createAppSession(code, verifier);
  keepSession(session.token);
  await connect(session.token);
}

/**
 * Signs out of this browser, and of the console that signed it in, which comes back here. Nothing of the
 * account stays in memory, since the page is left.
 */
export async function signOut() {
  closeLive();
  const id = token.value?.split("_")[1] ?? "";
  await leaveBrowserAccount(relay());
  store(TOKEN_KEY, null);
  location.assign(appSignoutUrl(relayOrigin, APP, id));
}

/** Signs in through the console, which sends people back to this page. */
export function signInWithConsole() {
  void startAppSignin({ relay: relayOrigin, app: APP }).catch(fail);
}
