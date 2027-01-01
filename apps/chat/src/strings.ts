// String catalog for SubEtha Chat (^chat-app-i18n): typed keys, placeholder interpolation,
// runtime locale registration, and reactive locale switching with English fallback.
import { signal } from "@preact/signals";

export const EN = {
  "app.name": "SubEtha Chat",
  "app.loading": "Loading…",
  "app.skipToConversation": "Skip to the conversation",
  "app.signOut": "Sign out",
  "app.close": "Close",
  "app.reportProblem": "Report a problem",

  "signin.tagline": "Channels, threads and DMs on the SubEtha relay.",
  "signin.consoleButton": "Sign in with the console",
  "signin.tokenLabel": "Or paste an API token",
  "signin.tokenOnly": "API token",
  "signin.submit": "Sign in",

  "nav.workspacesLabel": "Workspaces and channels",
  "nav.allWorkspaces": "All workspaces…",
  "nav.channels": "Channels",
  "nav.createChannel": "Create a channel",
  "nav.directMessages": "Direct messages",
  "nav.newDm": "New direct message",
  "nav.later": "Later",
  "nav.reminders": "Reminders",
  "nav.notifications": "Notifications",
  "nav.policy": "Policy",
  "nav.integrations": "Integrations",
  "nav.invitePeople": "Invite people",

  "room.noRoom": "Pick a channel, or create one with + in the sidebar.",
  "room.noMessages": "No messages yet. Say hello!",
  "room.loadOlder": "Load older messages",
  "room.jumpToLatest": "Jump to the latest messages",
  "room.newMessages": "New messages",
  "room.jumpToDate": "Jump to date",
  "room.leave": "Leave",
  "room.messagePlaceholder": "Message {title}",
  "room.offlineBanner": "Offline — messages you send are queued and will send automatically when you reconnect.",

  "thread.title": "Thread",
  "thread.follow": "Follow",
  "thread.following": "Following",
  "thread.close": "Close thread",
  "thread.replyPlaceholder": "Reply…",
  "thread.gone": "This thread is gone.",

  "later.title": "Later",
  "later.subtitle": "Use 🔖 on any message to save it here across devices.",
  "later.open": "In progress",
  "later.empty": "Nothing saved.",
  "later.done": "Completed",
  "later.markDone": "Mark done",
  "later.reopen": "Reopen",
  "later.remove": "Remove",

  "reminders.title": "Reminders",
  "reminders.upcoming": "Upcoming",
  "reminders.empty": "Nothing scheduled.",
  "reminders.done": "Done",
  "reminders.delete": "Delete",

  "notifications.title": "Notifications",
  "notifications.browserPushTitle": "Browser push on this device",
  "notifications.browserPushOn": "Turn on browser push",
  "notifications.browserPushOff": "Turn off browser push",
  "notifications.enabled": "Enabled",
  "notifications.off": "Off",
  "notifications.working": "Working…",
} as const;

export type StringKey = keyof typeof EN;
export type StringCatalog = Partial<Record<StringKey, string>>;

const LOCALE_KEY = "subetha.chat.locale";
const catalogs = new Map<string, StringCatalog>([["en", EN]]);

function detectLocale(): string {
  try {
    const saved = localStorage.getItem(LOCALE_KEY);
    if (saved) return saved.toLowerCase();
  } catch { /* ignore */ }
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language.toLowerCase();
  }
  return "en";
}

const locale = signal<string>(detectLocale());

/** Registers translations for a BCP-47 language tag (e.g. `"es"`, `"fr-CA"`). */
export function registerLocale(tag: string, strings: StringCatalog): void {
  const norm = tag.trim().toLowerCase();
  catalogs.set(norm, { ...(catalogs.get(norm) ?? {}), ...strings });
}

/** Switches the active UI locale and persists it in localStorage. */
export function setLocale(tag: string): void {
  const norm = tag.trim().toLowerCase() || "en";
  locale.value = norm;
  try { localStorage.setItem(LOCALE_KEY, norm); } catch { /* ignore */ }
}

/** Returns registered locale codes (always includes `"en"`). */
export function availableLocales(): string[] {
  return [...catalogs.keys()];
}

/**
 * Looks up a localized string by key with `{name}` placeholder interpolation.
 * Resolution order: exact locale (`es-mx`) -> base language (`es`) -> English (`en`).
 */
export function t(key: StringKey, vars?: Record<string, string | number>, lang = locale.value): string {
  const norm = lang.toLowerCase();
  const base = norm.split("-")[0] ?? "en";
  const raw = catalogs.get(norm)?.[key] ?? catalogs.get(base)?.[key] ?? EN[key];
  if (!vars) return raw;
  return raw.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : `{${k}}`));
}
