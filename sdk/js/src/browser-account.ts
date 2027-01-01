// One browser, several accounts: what the console and chat keep in local storage for an account
// (topic keys, device keys, drafts, unsent messages) stays with it. Signing out, or in as someone
// else, sets it aside, and it is there again when that account comes back.
import { endBrowserPush, type PushClient, type PushWindow } from "./browser-push.ts";

const PREFIX = "subetha.";
/** The account whose entries are in place, or were when it signed out. */
const ACCOUNT = "subetha.account";
const KEPT = "subetha.kept.";
/** Entries of the browser rather than of an account. Any other `subetha.` entry is the account's. */
const BROWSER_WIDE = new Set([ACCOUNT, "subetha.token", "subetha.chat.session", "subetha.appSessions", "subetha.copyLang", "subetha.chat.locale", "subetha.chat.skinTone", "subetha.chat.emojiStyle"]);

/** The calls of a SubEtha client that signing out needs. */
export interface SignedInClient extends PushClient { endSignin(): Promise<unknown> }
type AccountWindow = PushWindow & { localStorage: { readonly length: number; key(index: number): string | null } };
const page = () => globalThis as unknown as AccountWindow;

/** Sets the current account's entries aside; true when there were any. */
function setAside({ localStorage: s }: AccountWindow): boolean {
  const account = s.getItem(ACCOUNT);
  const keys = Array.from({ length: s.length }, (_, i) => s.key(i)!).filter((k) => k.startsWith(PREFIX) && !k.startsWith(KEPT) && !BROWSER_WIDE.has(k));
  if (!account || !keys.length) return false;
  const kept = JSON.parse(s.getItem(KEPT + account) ?? "{}") as Record<string, string>;
  for (const k of keys) kept[k] = s.getItem(k)!;
  s.setItem(KEPT + account, JSON.stringify(kept));
  for (const k of keys) s.removeItem(k);
  return true;
}

/** Puts an account's entries back; true when there were any. */
function putBack({ localStorage: s }: AccountWindow, account: string): boolean {
  s.setItem(ACCOUNT, account);
  const kept = s.getItem(KEPT + account);
  if (!kept) return false;
  for (const [k, v] of Object.entries(JSON.parse(kept) as Record<string, string>)) s.setItem(k, v);
  s.removeItem(KEPT + account);
  return true;
}

/**
 * Call when a sign-in shows which account it opened. True when what is stored changed hands: reload,
 * because the page read the old entries. Another account's push notifications to this browser stop.
 */
export async function enterBrowserAccount(account: string, win = page()): Promise<boolean> {
  try {
    const before = win.localStorage.getItem(ACCOUNT);
    const other = !!before && before !== account;
    if (other) await endBrowserPush(null, win);
    const aside = other && setAside(win);
    return putBack(win, account) || aside;
  } catch { return false; /* storage is off: nothing is kept */ }
}

/**
 * Call before the sign-in is dropped, with its client: ends push to this browser and the session at
 * the relay, and sets the account's entries aside. An API token somebody pasted keeps working.
 */
export async function leaveBrowserAccount(client: SignedInClient | null, win = page()): Promise<void> {
  await endBrowserPush(client, win);
  try { await client?.endSignin(); } catch { /* offline, or it ended already: it expires by itself */ }
  try { setAside(win); } catch { /* storage is off: nothing is kept */ }
}
