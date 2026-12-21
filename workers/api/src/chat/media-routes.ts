// Chat REST routes for uploads, custom emoji and link previews.
import type { Hono } from "hono";
import { CUSTOM_EMOJI_RE, isSystemShortcode } from "@subetha/sdk/chat";
import { ulid } from "@subetha/sdk/protocol";
import { audit } from "../accounts.ts";
import { actorOf } from "../auth.ts";
import { ApiError, unwrap } from "../errors.ts";
import { sha256Hex } from "../crypto.ts";
import { completePresignedUpload, deleteR2Files, EMOJI_EXPIRES, emojiTopic, fileUrl, imageSize, initPresignedUpload, MAX_EMOJI_BYTES, MAX_EMOJI_SIDE, MAX_LARGE_UPLOAD_BYTES, MAX_UPLOAD_BYTES, sniffType, storeUpload, verifyDirectUpload } from "./media.ts";
import { fetchPreview, unfurlRefusal, type Preview } from "./unfurl.ts";
import { mediaMechanisms } from "./policy.ts";
import { wsParam, body, type ChatRouteKit } from "./route-helpers.ts";
import type { Vars } from "../http.ts";

export function registerMediaRoutes(app: Hono<Vars>, kit: ChatRouteKit) {
  const { meter, ws, rawBody, member } = kit;
  // ---------- uploads, custom emoji, link previews ----------
  app.post("/v1/chat/:ws/uploads", async (c) => {
    const { p, id } = await member(c);
    const bytes = await rawBody(c, MAX_UPLOAD_BYTES);
    await meter(c, id, p, "chat_change");
    const name = c.req.query("name") ?? c.req.header("x-filename") ?? "file";
    // Early check against the workspace (and, with ?channel=, that channel); posting checks again.
    const declared = c.req.header("content-type") ?? "";
    const needs = mediaMechanisms([{ type: declared.startsWith("video/") ? declared : sniffType(bytes), size: bytes.length }]);
    if (needs.length) {
      const v = unwrap(await ws(c).mechanisms(id, needs, c.req.query("channel") || null));
      const off = needs.find((m) => !v[m]?.applies);
      if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
    }
    return c.json(await storeUpload(c.env, wsParam(c), id, { name, declared, bytes }), 201);
  });

  /** Initiates a presigned direct upload (up to 100 MB, gated by `large_media` / `video_upload`). */
  app.post("/v1/chat/:ws/uploads/presign", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c);
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : "file";
    const contentType = typeof b.content_type === "string" && b.content_type.trim() ? b.content_type.trim() : "application/octet-stream";
    const size = Number(b.size);
    if (!Number.isInteger(size) || size < 1) throw new ApiError("bad_request", "size must be a positive integer");
    if (size > MAX_LARGE_UPLOAD_BYTES) throw new ApiError("message_too_large", `large uploads are limited to ${MAX_LARGE_UPLOAD_BYTES / 1024 / 1024} MB`);
    const channel = typeof b.channel === "string" && b.channel ? b.channel.replace(/^#/, "") : null;
    const needs = mediaMechanisms([{ type: contentType, size }]);
    if (needs.length) {
      const v = unwrap(await ws(c).mechanisms(id, needs, channel));
      const off = needs.find((m) => !v[m]?.applies);
      if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
    }
    await meter(c, id, p, "chat_change");
    return c.json(await initPresignedUpload(c.env, wsParam(c), id, { name, contentType, size }), 201);
  });

  /** Signed streaming PUT target when R2 S3 credentials aren't configured: streams straight to R2 without RAM buffering. */
  app.put("/v1/chat/:ws/uploads/direct/:uid", async (c) => {
    if (!c.env.FILES) throw new ApiError("unsupported", "uploads are not enabled");
    const wsName = wsParam(c);
    const uid = c.req.param("uid");
    const exp = Number(c.req.query("exp") ?? "0");
    const max = Number(c.req.query("max") ?? "0");
    const sig = c.req.query("sig") ?? "";
    if (!/^[0-9a-z]{26}$/.test(uid) || !(await verifyDirectUpload(c.env, wsName, uid, exp, max, sig))) {
      throw new ApiError("unauthorized", "invalid or expired upload signature");
    }
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > Math.min(max, MAX_LARGE_UPLOAD_BYTES)) throw new ApiError("message_too_large", "upload exceeds presigned size");
    const ct = (c.req.header("content-type") ?? "application/octet-stream").split(";")[0]!.trim() || "application/octet-stream";
    const bodyStream = c.req.raw.body;
    if (!bodyStream) throw new ApiError("bad_request", "empty upload");
    const put = await c.env.FILES.put(`att/${uid}`, bodyStream, { httpMetadata: { contentType: ct } });
    if (!put || put.size < 1) throw new ApiError("bad_request", "empty upload");
    if (put.size > Math.min(max, MAX_LARGE_UPLOAD_BYTES)) {
      await c.env.FILES.delete(`att/${uid}`);
      throw new ApiError("message_too_large", "upload exceeds presigned size");
    }
    return c.json({ uploaded: true, id: uid, size: put.size });
  });

  /** Finalizes a presigned upload after bytes are in R2, sniffing its real type and checking mechanisms. */
  app.post("/v1/chat/:ws/uploads/:uid/complete", async (c) => {
    const { p, id } = await member(c);
    const b = await body(c).catch(() => ({} as Record<string, unknown>));
    const channel = typeof b.channel === "string" && b.channel ? b.channel.replace(/^#/, "") : (c.req.query("channel") || null);
    await meter(c, id, p, "chat_change");
    const view = await completePresignedUpload(c.env, wsParam(c), id, c.req.param("uid"), async (type, size) => {
      const needs = mediaMechanisms([{ type, size }]);
      if (needs.length) {
        const v = unwrap(await ws(c).mechanisms(id, needs, channel));
        const off = needs.find((m) => !v[m]?.applies);
        if (off) throw new ApiError("mechanism_off", v[off]?.reason, { mechanism: off });
      }
    });
    return c.json(view, 201);
  });

  app.get("/v1/chat/:ws/emoji", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p);
    const list = unwrap(await ws(c).listEmoji(id));
    return c.json({ emoji: list.map((e) => ({ name: e.name, url: fileUrl(c.env, e.file_id, e.file_name), type: e.type, created_by: e.created_by, created_at: e.created_at })) });
  });

  app.put("/v1/chat/:ws/emoji/:name", async (c) => {
    const { p, id } = await member(c);
    const name = c.req.param("name")!;
    if (!CUSTOM_EMOJI_RE.test(name)) throw new ApiError("bad_request", "an emoji name is 1–64 of a-z 0-9 _ + - (not all digits)");
    if (isSystemShortcode(name)) throw new ApiError("conflict", `:${name}: is a standard emoji`);
    if (!c.env.FILES) throw new ApiError("unsupported", "uploads are not enabled");
    const { owner } = unwrap(await ws(c).canAddEmoji(id, name));
    const bytes = await rawBody(c, MAX_EMOJI_BYTES);
    const type = sniffType(bytes);
    if (!/^image\/(png|gif|webp)$/.test(type)) throw new ApiError("bad_request", "custom emoji are PNG, GIF or WebP images");
    const size = imageSize(bytes);
    if (!size || size.width > MAX_EMOJI_SIDE || size.height > MAX_EMOJI_SIDE) throw new ApiError("bad_request", `custom emoji are at most ${MAX_EMOJI_SIDE}×${MAX_EMOJI_SIDE} pixels`);
    await meter(c, id, p, "chat_setup");
    const fileId = ulid().toLowerCase();
    const fileName = `${name}.${type.slice(6)}`;
    await c.env.FILES.put(`att/${fileId}`, bytes, { httpMetadata: { contentType: type } });
    try {
      await c.env.DB.prepare("INSERT INTO files (id, topic, owner_account_id, name, type, size, message_id, expires, created_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)")
        .bind(fileId, emojiTopic(wsParam(c)), owner, fileName, type, bytes.length, EMOJI_EXPIRES, Date.now()).run();
      const e = unwrap(await ws(c).addEmoji(id, { name, file_id: fileId, file_name: fileName, type }));
      await audit(c.env, id, actorOf(p), "chat.emoji.add", { workspace: wsParam(c), name });
      return c.json({ name: e.name, url: fileUrl(c.env, fileId, fileName), type, created_by: e.created_by, created_at: e.created_at }, 201);
    } catch (err) {
      await deleteR2Files(c.env.FILES, [fileId]);
      await c.env.DB.prepare("DELETE FROM files WHERE id = ?").bind(fileId).run();
      throw err;
    }
  });

  app.delete("/v1/chat/:ws/emoji/:name", async (c) => {
    const { p, id } = await member(c);
    await meter(c, id, p, "chat_change");
    const name = c.req.param("name")!;
    const { file_id } = unwrap(await ws(c).removeEmoji(id, name));
    if (c.env.FILES) await deleteR2Files(c.env.FILES, [file_id]);
    await c.env.DB.prepare("DELETE FROM files WHERE id = ?").bind(file_id).run();
    await audit(c.env, id, actorOf(p), "chat.emoji.remove", { workspace: wsParam(c), name });
    return c.json({ removed: true });
  });

  app.get("/v1/chat/:ws/unfurl", async (c) => {
    const { p, id } = await member(c);
    // Mechanism link_unfurl, for this member (in the channel named by ?channel=, else workspace-wide).
    const v = unwrap(await ws(c).mechanisms(id, ["link_unfurl"], c.req.query("channel") || null)).link_unfurl!;
    if (!v.applies) throw new ApiError("mechanism_off", v.reason, { mechanism: "link_unfurl" });
    const url = c.req.query("url") ?? "";
    const refused = unfurlRefusal(url);
    if (refused) throw new ApiError("bad_request", refused);
    await meter(c, id, p);
    const key = `unfurl:v1:${await sha256Hex(new URL(url).toString())}`;
    const cached = await c.env.CACHE.get<Preview & { unavailable?: string }>(key, "json");
    if (cached) return c.json(cached);
    await meter(c, id, p, "chat_link_preview");
    let preview: Preview & { unavailable?: string };
    try {
      preview = await fetchPreview(url);
    } catch (e) {
      preview = { url, unavailable: e instanceof Error ? e.message : "unavailable" };
    }
    await c.env.CACHE.put(key, JSON.stringify(preview), { expirationTtl: preview.unavailable ? 3600 : 86400 });
    return c.json(preview);
  });
}
