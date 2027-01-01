// Browser-side media work for uploads (spec/chat.md §3.6): read a picked file, learn an image's
// or video's size and a recording's duration, grab a video's still frame for its poster, and
// shrink custom emoji to fit 128×128. Everything here fails soft: a file the browser can't
// decode is still uploaded, just without media hints.

import { relayOrigin } from "./relay.ts";

/** The relay's upload limit (workers/api/src/chat/media.ts MAX_UPLOAD_BYTES). */
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_EMOJI_BYTES = 256 * 1024;
const MAX_EMOJI_SIDE = 128;

export interface MediaInfo { width?: number; height?: number; duration?: number; poster?: Blob }

export const kindOf = (type: string | undefined) =>
  type?.startsWith("image/") ? "image" : type?.startsWith("video/") ? "video" : type?.startsWith("audio/") ? "audio" : "file";

/** `1.2 MB`. */
export function formatSize(n: number | undefined): string {
  if (n === undefined) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** `1:05`, `1:02:03`. */
export function formatDuration(s: number | undefined): string {
  if (s === undefined || !Number.isFinite(s)) return "";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(sec).padStart(2, "0")}`;
}

/** Scales (w, h) down to fit in max×max, keeping the aspect ratio. */
export function fitWithin(w: number, h: number, max: number): { width: number; height: number } {
  const k = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

function canvasBlob(c: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((r) => c.toBlob(r, type, quality));
}

async function imageInfo(file: Blob): Promise<MediaInfo> {
  const bmp = await createImageBitmap(file);
  const info = { width: bmp.width, height: bmp.height };
  bmp.close();
  return info;
}

/** A video or audio file's size and duration, and a video's still frame (as WebP or JPEG). */
async function playerInfo(file: Blob, video: boolean): Promise<MediaInfo> {
  const url = URL.createObjectURL(file);
  const el = document.createElement(video ? "video" : "audio");
  el.preload = "metadata";
  el.muted = true;
  try {
    await new Promise<void>((ok, bad) => { el.onloadedmetadata = () => ok(); el.onerror = () => bad(new Error("can't decode")); el.src = url; });
    const info: MediaInfo = {};
    if (Number.isFinite(el.duration)) info.duration = Math.round(el.duration);
    if (!(el instanceof HTMLVideoElement) || !el.videoWidth) return info;
    info.width = el.videoWidth;
    info.height = el.videoHeight;
    // A frame a little way in (the very first is often black).
    const at = Number.isFinite(el.duration) ? Math.min(1, el.duration / 3) : 0;
    await new Promise<void>((ok) => { el.onseeked = () => ok(); el.currentTime = at; if (at === 0) setTimeout(ok, 50); });
    const { width, height } = fitWithin(el.videoWidth, el.videoHeight, 1280);
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    c.getContext("2d")!.drawImage(el, 0, 0, width, height);
    const blob = (await canvasBlob(c, "image/webp", 0.8)) ?? (await canvasBlob(c, "image/jpeg", 0.8));
    if (blob && blob.size) info.poster = blob;
    return info;
  } finally {
    el.removeAttribute("src");
    el.load();
    URL.revokeObjectURL(url);
  }
}

/** What the browser can tell about a file before it's uploaded (nothing, if it can't decode it). */
async function probe(file: Blob): Promise<MediaInfo> {
  try {
    const kind = kindOf(file.type);
    if (kind === "image") return (await withTimeout(imageInfo(file), 5000)) ?? {};
    if (kind === "video" || kind === "audio") return (await withTimeout(playerInfo(file, kind === "video"), 8000)) ?? {};
  } catch { /* undecodable: upload without hints */ }
  return {};
}

/**
 * An image ready to be a custom emoji: PNG, GIF or WebP within 128×128 and 256 KB. Images that
 * already fit are kept as they are (so GIFs stay animated); others are redrawn as PNG.
 */
export async function emojiImage(file: Blob): Promise<{ bytes: Uint8Array; type: string }> {
  const bmp = await createImageBitmap(file).catch(() => { throw new Error("That file isn't an image this browser can read."); });
  try {
    const fits = bmp.width <= MAX_EMOJI_SIDE && bmp.height <= MAX_EMOJI_SIDE;
    if (fits && /^image\/(png|gif|webp)$/.test(file.type) && file.size <= MAX_EMOJI_BYTES) return { bytes: new Uint8Array(await file.arrayBuffer()), type: file.type };
    const { width, height } = fitWithin(bmp.width, bmp.height, MAX_EMOJI_SIDE);
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    c.getContext("2d")!.drawImage(bmp, 0, 0, width, height);
    const blob = await canvasBlob(c, "image/png");
    if (!blob) throw new Error("Couldn't convert that image.");
    return { bytes: new Uint8Array(await blob.arrayBuffer()), type: "image/png" };
  } finally {
    bmp.close();
  }
}

/** True if a URL is a file this relay serves (only those are shown inline: `external_images` deny). */
export function relayFile(url: string | undefined, origin: string): boolean {
  if (!url) return false;
  try {
    const u = new URL(url, origin);
    return u.origin === origin && u.pathname.startsWith("/file/");
  } catch { return false; }
}

/** A relay image's thumbnail URL (the relay falls back to the original for types it can't scale). */
export function thumbUrl(url: string, width: number): string {
  const u = new URL(url, relayOrigin);
  u.searchParams.set("w", String(width));
  return u.toString();
}

import type { EncryptedAttachmentMeta } from "@subetha/sdk/chat";

export interface UploadedFile { name: string; url: string; type: string; size: number; width?: number; height?: number; enc?: EncryptedAttachmentMeta }
export interface PreparedAttachment { name: string; url: string; type?: string; size?: number; width?: number; height?: number; duration?: number; poster?: string; enc?: EncryptedAttachmentMeta }

/**
 * Uploads a picked, dropped or pasted file and returns the attachment to post: media hints
 * from the browser, and for a video an uploaded still frame as its poster.
 */
export async function prepareAttachment(file: File, upload: (f: { name: string; bytes: Uint8Array; type?: string }) => Promise<UploadedFile>): Promise<PreparedAttachment> {
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(`${file.name} is over ${formatSize(MAX_UPLOAD_BYTES)}`);
  const info = await probe(file);
  const u = await upload({ name: file.name || "file", bytes: new Uint8Array(await file.arrayBuffer()), ...(file.type ? { type: file.type } : {}) });
  const a: PreparedAttachment = { name: u.name, url: u.url, type: u.type, size: u.size, ...(u.enc ? { enc: u.enc } : {}) };
  const kind = kindOf(u.type);
  const width = info.width ?? u.width, height = info.height ?? u.height;
  if (width && height && kind !== "audio" && kind !== "file") { a.width = width; a.height = height; }
  if ((kind === "video" || kind === "audio") && info.duration !== undefined) a.duration = info.duration;
  // Never upload an unencrypted video poster frame when the attachment itself is end-to-end encrypted.
  if (kind === "video" && info.poster && !u.enc) {
    try {
      const base = (file.name || "video").replace(/\.[^.]*$/, "");
      const p = await upload({ name: `${base}-poster.${info.poster.type === "image/webp" ? "webp" : "jpg"}`, bytes: new Uint8Array(await info.poster.arrayBuffer()), type: info.poster.type });
      a.poster = p.url;
    } catch { /* the video still posts without a poster */ }
  }
  return a;
}
