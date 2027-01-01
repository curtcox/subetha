// Files in R2 once they are stored (`att/<id>`, with a D1 `files` row): their thumbnails, how
// /file serves them, binding them to a message, and deleting them.
import { ApiError } from "./errors.ts";
import { fileQueries } from "./file-queries.ts";
import type { Env } from "./types.ts";

/** Thumbnail widths /file serves with ?w= (made once, kept in R2 next to the original). */
const THUMB_WIDTHS = [320, 640] as const;

/** R2 keys of files and their thumbnails. */
function r2Keys(ids: string[]): string[] {
  return ids.flatMap((id) => [`att/${id}`, ...THUMB_WIDTHS.map((w) => `thumb/${id}/${w}`)]);
}

/** Deletes files and their thumbnails from R2 (at most 1000 keys per call). */
export async function deleteR2Files(bucket: R2Bucket, ids: string[]) {
  const keys = r2Keys(ids);
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

/** Whether /file shows this type in the browser; everything else (SVG included) downloads. */
export function servesInline(type: string): boolean {
  return /^(image\/(png|jpeg|gif|webp|avif)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp4|ogg|wav|webm|flac)|text\/plain|application\/pdf)$/.test(type);
}

/** After the publish: uploads belong to the message that names them (and its topic's owner pays downloads). */
export async function bindUploads(env: Env, ids: string[], topic: string, owner: string, messageId: string, expires: number) {
  if (!ids.length) return;
  await env.DB.batch(ids.map((id) => fileQueries.bindUpload(env.DB).bind(topic, owner, messageId, expires, id)));
}

/**
 * A stored thumbnail (WebP, `width` wide) of an image file, made with the Images binding the
 * first time it's asked for. Reserves the thumbnail charge BEFORE calling Cloudflare Images
 * (PRINCIPLES.md §4.3.2), settles on success, and releases the hold if transformation fails.
 * Null when thumbnails aren't available for this file; callers serve the original instead.
 */
export async function thumbnail(
  env: Env,
  id: string,
  type: string,
  width: number,
  reserve: () => Promise<{ settle: () => Promise<void>; release: () => Promise<void> }>,
): Promise<R2ObjectBody | null> {
  if (!env.FILES || !env.IMAGES || !(THUMB_WIDTHS as readonly number[]).includes(width)) return null;
  if (!/^image\/(png|jpeg|webp|avif)$/.test(type)) return null; // GIFs keep their animation
  const key = `thumb/${id}/${width}`;
  const cached = await env.FILES.get(key);
  if (cached) return cached;
  const original = await env.FILES.get(`att/${id}`);
  if (!original) return null;
  const hold = await reserve();
  try {
    const out = await env.IMAGES.input(original.body).transform({ width, fit: "scale-down" }).output({ format: "image/webp", quality: 80 });
    const bytes = new Uint8Array(await out.response().arrayBuffer());
    await env.FILES.put(key, bytes, { httpMetadata: { contentType: "image/webp" } });
    await hold.settle();
    return await env.FILES.get(key);
  } catch (e) {
    await hold.release().catch(() => {});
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
