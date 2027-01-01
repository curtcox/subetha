// Signed posts as a DBA/browser device (^chat-app-auth).
import {
  base64urlDecode, base64urlEncode, deviceKeyFromSeed, generateDeviceKey, signEnvelope, ulid,
  type Attachment, type DeviceKey, type Envelope, type SubEtha,
} from "@subetha/sdk";
import { CHAT_MARKDOWN, mentionsOf, type ChatRoom } from "@subetha/sdk/chat";
import { roomTopic } from "./route.ts";

/** Shared with the console (apps/site/public/console/state.js): 32-byte Ed25519 seed in base64url. */
export const BROWSER_SEED_KEY = "subetha.browserDeviceSeed";
export const SIGN_POSTS_KEY = "subetha.chat.signPosts";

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
