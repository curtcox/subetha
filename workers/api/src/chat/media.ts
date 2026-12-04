// SubEtha Chat media (CHAT_PLAN §3.4–§3.5): uploads that become message attachments, image
// thumbnails, and custom emoji images. Files live in R2 under `att/<id>` with a D1 `files` row,
// like ntfy-style attachments, so downloads (/file/:id), rent, purges and expiry work the same.
import { ulid, type Envelope } from "@subetha/sdk/protocol";
import { ApiError } from "../errors.ts";
import type { Env } from "../types.ts";

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_EMOJI_BYTES = 256 * 1024;
export const MAX_EMOJI_SIDE = 128;
/** An upload not attached to a message within this time is deleted (cron deleteExpiredFiles). */
export const PENDING_UPLOAD_S = 3600;
/** Custom emoji live as long as the workspace (deleted with it, or by an admin). */
export const EMOJI_EXPIRES = 4_102_444_800; // 2100-01-01
/** Thumbnail widths /file serves with ?w= (made once, kept in R2 next to the original). */
export const THUMB_WIDTHS = [320, 640] as const;

/** The pseudo-topics that own a workspace's pending uploads and custom emoji in `files`. */
export const uploadsTopic = (ws: string) => `@${ws}/uploads`;
export const emojiTopic = (ws: string) => `@${ws}/emoji`;

/** R2 keys of files and their thumbnails. */
export function r2Keys(ids: string[]): string[] {
  return ids.flatMap((id) => [`att/${id}`, ...THUMB_WIDTHS.map((w) => `thumb/${id}/${w}`)]);
}

/** Deletes files and their thumbnails from R2 (at most 1000 keys per call). */
export async function deleteR2Files(bucket: R2Bucket, ids: string[]) {
  const keys = r2Keys(ids);
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((x, i) => b[at + i] === x);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to));

/**
 * The type of an upload from its first bytes (never just the client's word). Unknown binary is
 * `application/octet-stream`, served as a download. `declared` only picks audio vs. video for
 * containers that hold either.
 */
export function sniffType(b: Uint8Array, declared = ""): string {
  const av = (kind: string) => (declared.startsWith("audio/") ? `audio/${kind}` : `video/${kind}`);
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a") return "image/gif";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") return "image/webp";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(b, 4, 8) === "ftyp") {
    const brand = ascii(b, 8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "qt  ") return "video/quicktime";
    if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
    return av("mp4");
  }
  if (startsWith(b, [0x1a, 0x45, 0xdf, 0xa3])) return av("webm");
  if (ascii(b, 0, 4) === "OggS") return declared.startsWith("video/") ? "video/ogg" : "audio/ogg";
  if (ascii(b, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(b, 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0 && b.length > 2)) return "audio/mpeg";
  if (ascii(b, 0, 5) === "%PDF-") return "application/pdf";
  if (startsWith(b, [0x50, 0x4b, 0x03, 0x04])) return "application/zip";
  const head = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(b.subarray(0, 512)).trimStart().toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) return "image/svg+xml";
  if (isText(b)) return /\.(md|markdown)$/i.test(declared) ? "text/markdown" : "text/plain";
  return "application/octet-stream";
}

function isText(b: Uint8Array): boolean {
  const sample = b.subarray(0, 4096);
  if (sample.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(sample.length < b.length ? sample.subarray(0, sample.length - 4) : sample); return true; } catch { return false; }
}

/** Width and height of a PNG, GIF, WebP or JPEG from its header, or null. */
export function imageSize(b: Uint8Array): { width: number; height: number } | null {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    if (startsWith(b, [0x89, 0x50, 0x4e, 0x47]) && ascii(b, 12, 16) === "IHDR") return { width: dv.getUint32(16), height: dv.getUint32(20) };
    if (ascii(b, 0, 3) === "GIF") return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
    if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP") {
      const chunk = ascii(b, 12, 16);
      if (chunk === "VP8X") return { width: 1 + (b[24]! | (b[25]! << 8) | (b[26]! << 16)), height: 1 + (b[27]! | (b[28]! << 8) | (b[29]! << 16)) };
      if (chunk === "VP8L") { const v = dv.getUint32(21, true); return { width: (v & 0x3fff) + 1, height: ((v >> 14) & 0x3fff) + 1 }; }
      if (chunk === "VP8 ") return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
      return null;
    }
    if (startsWith(b, [0xff, 0xd8])) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1]!;
        const len = dv.getUint16(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { width: dv.getUint16(i + 7), height: dv.getUint16(i + 5) };
        i += 2 + len;
      }
    }
  } catch { /* truncated */ }
  return null;
}

/** Whether /file shows this type in the browser; everything else (SVG included) downloads. */
export function servesInline(type: string): boolean {
  return /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp4|ogg|wav|webm|flac)|text\/plain|application\/pdf)$/.test(type);
}

const safeName = (name: string) => {
  const n = name.replace(/[\u0000-\u001f\u007f/\\]/g, "_").trim().slice(0, 200);
  return n || "file";
};

export interface UploadView { id: string; name: string; type: string; size: number; url: string; expires: number; width?: number; height?: number }

/** Stores an upload for a workspace member; it becomes an attachment when a post names its URL. */
export async function storeUpload(env: Env, ws: string, account: string, file: { name: string; declared: string; bytes: Uint8Array }): Promise<UploadView> {
  if (!env.FILES) throw new ApiError("unsupported", "uploads are not enabled");
  if (!file.bytes.length) throw new ApiError("bad_request", "empty upload");
  if (file.bytes.length > MAX_UPLOAD_BYTES) throw new ApiError("message_too_large", `uploads are limited to ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
  const id = ulid().toLowerCase();
  const name = safeName(file.name);
  const type = sniffType(file.bytes, file.declared || name);
  const expires = Math.floor(Date.now() / 1000) + PENDING_UPLOAD_S;
  await env.FILES.put(`att/${id}`, file.bytes, { httpMetadata: { contentType: type } });
  await env.DB.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)")
    .bind(id, uploadsTopic(ws), account, name, type, file.bytes.length, expires, Date.now()).run();
  const size = type.startsWith("image/") ? imageSize(file.bytes) : null;
  return { id, name, type, size: file.bytes.length, url: fileUrl(env, id, name), expires, ...(size ? size : {}) };
}

export const fileUrl = (env: Env, id: string, name: string) => `${env.BASE_URL}/file/${id}/${encodeURIComponent(name)}`;

function uploadId(env: Env, url: unknown): string | null {
  if (typeof url !== "string") return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.origin !== new URL(env.BASE_URL).origin) return null;
  return /^\/file\/([0-9a-z]{26})(?:\/|$)/.exec(u.pathname)?.[1] ?? null;
}

type Attachment = NonNullable<Envelope["attachments"]>[number];
const posInt = (v: unknown, max: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 && v <= max ? v : undefined);

/**
 * Attachments that name the caller's pending uploads are rewritten from the stored files (name,
 * size and type come from the relay, not the client) and returned for binding to the message.
 * Others pass through as links. Media hints: `width`, `height`, `duration` (whole seconds) and
 * `poster` (another of the caller's uploads: a video's still frame).
 */
export async function resolveUploads(env: Env, ws: string, account: string, list: unknown): Promise<{ attachments?: Attachment[]; ids: string[]; bytes: number }> {
  if (!Array.isArray(list)) return { ids: [], bytes: 0 };
  const wanted = new Set<string>();
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    for (const k of ["url", "poster"] as const) { const id = uploadId(env, (a as Record<string, unknown>)[k]); if (id) wanted.add(id); }
  }
  if (!wanted.size) return { attachments: list as Attachment[], ids: [], bytes: 0 };
  const ids = [...wanted];
  const { results } = await env.DB.prepare(`SELECT id, name, type, size FROM files WHERE id IN (${ids.map(() => "?").join(",")}) AND topic = ? AND owner_account_id = ? AND message_id = ''`)
    .bind(...ids, uploadsTopic(ws), account).all<{ id: string; name: string; type: string; size: number }>();
  const rows = new Map(results.map((r) => [r.id, r]));
  const used: string[] = [];
  const out = (list as Record<string, unknown>[]).map((a) => {
    const row = rows.get(uploadId(env, a?.url) ?? "");
    if (!row) return a as unknown as Attachment;
    used.push(row.id);
    const v: Attachment & Record<string, unknown> = { name: row.name, url: fileUrl(env, row.id, row.name), size: row.size, type: row.type };
    const width = posInt(a.width, 20000), height = posInt(a.height, 20000);
    if (width && height) { v.width = width; v.height = height; }
    // Whole seconds: canonical JSON (spec §3) has integers only.
    if (typeof a.duration === "number" && a.duration >= 0 && a.duration <= 86400) v.duration = Math.round(a.duration);
    const poster = rows.get(uploadId(env, a.poster) ?? "");
    if (poster && poster.type.startsWith("image/") && (row.type.startsWith("video/") || row.type.startsWith("audio/"))) {
      v.poster = fileUrl(env, poster.id, poster.name);
      used.push(poster.id);
    }
    return v;
  });
  const unique = [...new Set(used)];
  return { attachments: out, ids: unique, bytes: unique.reduce((n, id) => n + rows.get(id)!.size, 0) };
}

/** After the post: the uploads belong to the message (and its topic's owner pays downloads). */
export async function bindUploads(env: Env, ids: string[], topic: string, owner: string, messageId: string, expires: number) {
  if (!ids.length) return;
  await env.DB.batch(ids.map((id) => env.DB.prepare("UPDATE files SET topic = ?, owner_account_id = ?, message_id = ?, expires = ? WHERE id = ? AND message_id = ''").bind(topic, owner, messageId, expires, id)));
}

/**
 * A stored thumbnail (WebP, `width` wide) of an image file, made with the Images binding the
 * first time it's asked for. Null when thumbnails aren't available for this file; callers serve
 * the original instead.
 */
export async function thumbnail(env: Env, id: string, type: string, width: number, charge: () => Promise<void>): Promise<R2ObjectBody | null> {
  if (!env.FILES || !env.IMAGES || !(THUMB_WIDTHS as readonly number[]).includes(width)) return null;
  if (!/^image\/(png|jpeg|webp|avif)$/.test(type)) return null; // GIFs keep their animation
  const key = `thumb/${id}/${width}`;
  const cached = await env.FILES.get(key);
  if (cached) return cached;
  const original = await env.FILES.get(`att/${id}`);
  if (!original) return null;
  try {
    const out = await env.IMAGES.input(original.body).transform({ width, fit: "scale-down" }).output({ format: "image/webp", quality: 80 });
    const bytes = new Uint8Array(await out.response().arrayBuffer());
    await charge();
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: "image/webp" } });
    return await env.FILES.get(key);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return null; // not an image the transformer reads: serve the original
  }
}

/** A `Range: bytes=…` header as an R2 range, null for the whole file, or "unsatisfiable" (416). */
export function parseRange(header: string | null | undefined, size: number): { offset: number; length: number } | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null; // multi-range or malformed: send it all
  let start: number, end: number;
  if (m[1] === "") { const n = Number(m[2]); start = Math.max(0, size - n); end = size - 1; }
  else { start = Number(m[1]); end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  if (start >= size || start > end) return "unsatisfiable";
  return { offset: start, length: end - start + 1 };
}
