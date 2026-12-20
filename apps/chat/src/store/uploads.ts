// Uploads (encrypted ones included) and link previews.
import { decryptAttachment, parseInviteLink, type EncryptedAttachmentMeta, type ChatPreview, type ChatUpload } from "@subetha/sdk/chat";
import type { PreparedAttachment, UploadedFile } from "../media.ts";
import { e2eeFor } from "./e2ee.ts";
import { navigate } from "./navigation.ts";
import { mechanism } from "./policy.ts";
import { type OptIn, api, fail, pendingOptIns, workspace, workspaces } from "./state.ts";

/** Uploads a file for the next message in the open workspace. */
export async function upload(file: { name: string; bytes: Uint8Array; type?: string }): Promise<ChatUpload> {
  const w = workspace.value;
  if (!w) throw new Error("open a workspace first");
  return api().upload(w.ws, file);
}

/** Encrypts a file locally (AES-256-GCM) and uploads opaque ciphertext for an encrypted room. */
export async function uploadEncrypted(file: { name: string; bytes: Uint8Array; type?: string }): Promise<UploadedFile> {
  const w = workspace.value;
  if (!w) throw new Error("open a workspace first");
  const att = await (await e2eeFor(w.ws)).uploadEncrypted(file);
  return { name: att.enc.name, url: att.url!, type: att.enc.type, size: att.enc.size, enc: att.enc };
}

const decryptedUrls = new Map<string, Promise<string | null>>();
/** Downloads and decrypts an E2EE attachment into a local blob URL (cached per URL + digest). */
export function decryptAttachmentUrl(a: Pick<PreparedAttachment, "url" | "type" | "enc">): Promise<string | null> {
  if (!a.url || !a.enc) return Promise.resolve(null);
  const enc: EncryptedAttachmentMeta = a.enc;
  const cacheKey = `${a.url}#${enc.sha256}`;
  let p = decryptedUrls.get(cacheKey);
  if (!p) {
    p = (async () => {
      try {
        const res = await fetch(a.url);
        if (!res.ok) return null;
        const plain = await decryptAttachment(new Uint8Array(await res.arrayBuffer()), enc);
        if (!plain) return null;
        return URL.createObjectURL(new Blob([plain.slice().buffer as ArrayBuffer], { type: a.type || enc.type || "application/octet-stream" }));
      } catch {
        return null;
      }
    })();
    decryptedUrls.set(cacheKey, p);
  }
  return p;
}

let unfurlOff = false;
let unfurlProbe: Promise<unknown> | null = null;
const previews = new Map<string, Promise<ChatPreview | null>>();
/**
 * A link's preview, or null. The relay answers 403 when previews are off (mechanism
 * `link_unfurl`); after that the app stops asking.
 */
export function linkPreview(url: string): Promise<ChatPreview | null> {
  const w = workspace.value;
  if (!w || unfurlOff) return Promise.resolve(null);
  const lu = mechanism("link_unfurl");
  if (lu && !lu.applies) return Promise.resolve(null);
  const key = `${w.ws} ${url}`;
  let p = previews.get(key);
  if (!p) {
    const run = async () => {
      if (unfurlOff) return null;
      try {
        const r = await api().unfurl(w.ws, url);
        return r.unavailable || !r.title ? null : r;
      } catch (e) {
        if ((e as { status?: number }).status === 403) unfurlOff = true;
        return null;
      }
    };
    // The first request finds out whether previews are on; the rest wait for it.
    p = unfurlProbe ? unfurlProbe.then(run) : run();
    unfurlProbe ??= p;
    previews.set(key, p);
  }
  return p;
}

export async function refreshWorkspace() {
  const w = workspace.value;
  if (!w) return;
  const c = api();
  const [channels, dms, members] = await Promise.all([c.channels(w.ws), c.dms(w.ws), c.members(w.ws)]);
  if (workspace.value?.ws === w.ws) workspace.value = { ...workspace.value, channels: channels.channels, dms: dms.dms, members: members.members };
}

export async function refreshWorkspaces() {
  workspaces.value = (await api().workspaces()).workspaces;
}

export async function createWorkspace(o: { workspace: string; name?: string }) {
  try {
    const r = await api().createWorkspace({ workspace: o.workspace.replace(/^@/, "").trim().toLowerCase(), ...(o.name ? { name: o.name } : {}) });
    await refreshWorkspaces();
    navigate({ view: "room", ws: r.workspace.workspace.replace(/^@/, ""), room: { channel: r.general.name } });
  } catch (e) { fail(e); }
}

/** The opt-ins in a consent_required answer, or null for any other error. */
export function optInsOf(e: unknown): OptIn[] | null {
  const err = e as { code?: string; body?: { mechanisms?: OptIn[] } };
  return err.code === "consent_required" && Array.isArray(err.body?.mechanisms) ? err.body!.mechanisms! : null;
}

export async function joinWorkspace(o: { workspace: string; code: string; handle?: string; accept?: string[] }) {
  // The code field takes a whole invite link too.
  const link = parseInviteLink(o.code);
  const ws = link?.workspace ?? o.workspace.replace(/^@/, "").trim().toLowerCase();
  try {
    await api().join(ws, link?.code ?? o.code.trim(), { ...(o.handle ? { handle: o.handle.trim() } : {}), ...(o.accept ? { accept: o.accept } : {}) });
    pendingOptIns.value = null;
    await refreshWorkspaces();
    navigate({ view: "workspace", ws });
  } catch (e) {
    const list = optInsOf(e);
    if (list) pendingOptIns.value = { scope: "workspace", target: ws, list };
    else fail(e);
  }
}
