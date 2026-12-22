// Clerk sign-in inside SubEtha Chat and signed posts as a DBA/browser device (^chat-app-auth).
import {
  base64urlDecode, base64urlEncode, deviceKeyFromSeed, generateDeviceKey, signEnvelope, ulid,
  type Attachment, type DeviceKey, type Envelope, type SubEtha,
} from "@subetha/sdk";
import { CHAT_MARKDOWN, mentionsOf, type ChatRoom } from "@subetha/sdk/chat";
import { roomTopic } from "./route.ts";

/** Shared with the console (apps/site/public/console/state.js): 32-byte Ed25519 seed in base64url. */
export const BROWSER_SEED_KEY = "subetha.browserDeviceSeed";
export const SIGN_POSTS_KEY = "subetha.chat.signPosts";

export interface ClerkSessionLike {
  id: string;
  getToken(): Promise<string | null>;
}
export interface ClerkLike {
  session?: ClerkSessionLike | null;
  organization?: { id: string } | null;
  load(opts?: Record<string, unknown>): Promise<void>;
  addListener(cb: (state: { session?: ClerkSessionLike | null; organization?: { id: string } | null }) => void): void;
  mountSignIn(el: HTMLElement, opts?: Record<string, unknown>): void;
  unmountSignIn?(el: HTMLElement): void;
  signOut(after?: () => void): Promise<void>;
}

/** Extracts and validates the Clerk Frontend API host from a publishable key (`pk_test_...` / `pk_live_...`). */
export function parseClerkHost(publishableKey: string | undefined | null): string | null {
  if (!publishableKey || typeof publishableKey !== "string") return null;
  const parts = publishableKey.split("_");
  if (parts.length < 3) return null;
  try {
    const host = atob(parts[2]!).replace(/\$$/, "");
    return /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(host) ? host : null;
  } catch {
    return null;
  }
}

function loadScript(src: string, publishableKey?: string): Promise<void> {
  return new Promise((resolve, reject) => {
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
}

/** Loads Clerk JS when `/v1/config` exposes `clerk_publishable_key`. Returns null if unavailable. */
export async function initClerk(onChange: () => void): Promise<{ clerk: ClerkLike | null; restricted: boolean; error?: string }> {
  if (typeof window === "undefined" || typeof document === "undefined") return { clerk: null, restricted: false };
  const cfg = await fetch("/v1/config").then((r) => (r.ok ? r.json() : {})).catch(() => ({})) as {
    clerk_publishable_key?: string;
    clerk_signup_mode?: string;
  };
  const restricted = !!(cfg.clerk_publishable_key && cfg.clerk_signup_mode === "restricted");
  const host = parseClerkHost(cfg.clerk_publishable_key);
  if (!host || !cfg.clerk_publishable_key) return { clerk: null, restricted };
  try {
    const w = window as unknown as { Clerk?: ClerkLike; __internal_ClerkUICtor?: unknown };
    if (!w.Clerk) {
      await Promise.all([
        loadScript(`https://${host}/npm/@clerk/ui@1/dist/ui.browser.js`),
        loadScript(`https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, cfg.clerk_publishable_key),
      ]);
    }
    if (!w.Clerk) return { clerk: null, restricted, error: "Clerk failed to initialize." };
    await w.Clerk.load({
      ui: { ClerkUI: w.__internal_ClerkUICtor },
      signInFallbackRedirectUrl: "/chat/",
      signUpFallbackRedirectUrl: "/chat/",
    });
    let identity = `${w.Clerk.session?.id ?? ""}:${w.Clerk.organization?.id ?? ""}`;
    w.Clerk.addListener(({ session, organization }) => {
      // Undefined is a sign-out or switch under way; reloading now would cancel it.
      if (session === undefined) return;
      const next = `${session?.id ?? ""}:${organization?.id ?? ""}`;
      if (next === identity) return;
      identity = next;
      onChange();
    });
    return { clerk: w.Clerk, restricted };
  } catch {
    return { clerk: null, restricted, error: "Clerk sign-in is unavailable right now; use the console or an API token." };
  }
}

/** Loads the browser's persisted Ed25519 DBA/device signing key, if present. */
export async function loadBrowserDeviceKey(
  storage: Pick<Storage, "getItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): Promise<DeviceKey | null> {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BROWSER_SEED_KEY);
    if (!raw) return null;
    const seed = base64urlDecode(raw);
    if (seed.length !== 32) return null;
    return await deviceKeyFromSeed(seed);
  } catch {
    return null;
  }
}

/** Generates, persists, and registers this browser as an Ed25519 signing device on the account. */
export async function enrollBrowserSigningDevice(
  se: SubEtha,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage === "undefined" ? null : localStorage,
): Promise<DeviceKey> {
  let key = await loadBrowserDeviceKey(storage);
  if (!key) {
    key = await generateDeviceKey();
    if (storage && key.seed) storage.setItem(BROWSER_SEED_KEY, base64urlEncode(key.seed));
  }
  await se.request("POST", "/v1/devices", {
    name: `SubEtha Chat (${typeof navigator !== "undefined" ? (navigator.platform || "web") : "web"})`,
    public_key: base64urlEncode(key.publicKey),
    capabilities: ["ws"],
  }).catch((e: unknown) => {
    // 409 conflict means this browser's key is already registered on the account.
    if ((e as { status?: number }).status !== 409) throw e;
  });
  return key;
}

/** Builds and Ed25519-signs a chat post/reply envelope with the browser's DBA device key. */
export async function buildSignedChatEnvelope(o: {
  ws: string;
  room: ChatRoom;
  text: string;
  device: DeviceKey;
  thread?: string;
  broadcast?: boolean;
  attachments?: Attachment[];
  contentType?: Envelope["content_type"];
}): Promise<Envelope> {
  const ct: Envelope["content_type"] = o.contentType ?? CHAT_MARKDOWN;
  const mentions = ct === CHAT_MARKDOWN ? mentionsOf(o.text) : [];
  const kind = o.thread ? "reply" : "post";
  const env: Envelope = {
    id: ulid(),
    time: Math.floor(Date.now() / 1000),
    topic: roomTopic(o.ws, o.room),
    message: o.text,
    content_type: ct,
    ...(o.attachments?.length ? { attachments: o.attachments, attachment: o.attachments[0] } : {}),
    chat: {
      v: 1,
      kind,
      ...(o.thread ? { thread: o.thread.toUpperCase(), ...(o.broadcast ? { broadcast: true } : {}) } : {}),
      ...(mentions.length ? { mentions } : {}),
    },
  };
  return signEnvelope(env, o.device);
}
