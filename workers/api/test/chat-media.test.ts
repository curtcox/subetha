// SubEtha Chat Phase 3 (CHAT_PLAN.md §3.4–§3.5): uploads that become attachments, range
// requests, thumbnails, custom emoji and guarded link previews.
import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { auth, BASE, bootstrap } from "./helpers.ts";
import { imageSize, parseRange, presignR2Put, sniffType } from "../src/chat/media.ts";
import { fetchPreview, parsePreview, unfurlRefusal } from "../src/chat/unfurl.ts";

type Json = Record<string, any>;
const E = env as unknown as { DB: D1Database; FILES: R2Bucket };

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Json; headers: Headers }> {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : {}, headers: r.headers };
}

async function upload(token: string, ws: string, bytes: Uint8Array, name: string, type = "application/octet-stream") {
  const r = await SELF.fetch(`${BASE}/v1/chat/${ws}/uploads?name=${encodeURIComponent(name)}`, { method: "POST", headers: auth(token, { "content-type": type }), body: bytes });
  return { status: r.status, body: (await r.json()) as Json };
}

async function putEmoji(token: string, ws: string, name: string, bytes: Uint8Array) {
  const r = await SELF.fetch(`${BASE}/v1/chat/${ws}/emoji/${name}`, { method: "PUT", headers: auth(token, { "content-type": "image/png" }), body: bytes });
  return { status: r.status, body: (await r.json()) as Json };
}

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, {});
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code: inv.body.code, handle: "bob" })).status).toBe(201);
  return { owner, bob };
}

// ---------- test files ----------
const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
async function deflate(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
}
/** A solid-colour RGB PNG. */
async function png(width: number, height: number): Promise<Uint8Array> {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height); ihdr[8] = 8; ihdr[9] = 2;
  const raw = new Uint8Array((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([200, 60, 90], y * (width * 3 + 1) + 1 + x * 3);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", await deflate(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
/** Bytes that start like an MP4 (an `ftyp` box), then a counting pattern. */
const mp4 = () => { const b = new Uint8Array(4096); b.set([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom")]); for (let i = 12; i < b.length; i++) b[i] = i % 251; return b; };

describe("chat uploads", () => {
  it("sniffs types, attaches uploads to a post, and bills and binds them", async () => {
    const { owner, bob } = await workspace("media1");
    const video = await upload(bob.token, "media1", mp4(), "clip.mp4", "video/mp4");
    expect(video.status).toBe(201);
    expect(video.body).toMatchObject({ name: "clip.mp4", type: "video/mp4", size: 4096 });
    expect(video.body.url).toMatch(/^https?:\/\/[^/]+\/file\/[0-9a-z]{26}\/clip.mp4$/);
    const poster = await upload(bob.token, "media1", await png(16, 9), "poster.png", "image/png");
    expect(poster.body).toMatchObject({ type: "image/png", width: 16, height: 9 });
    // The client's type doesn't count: this "image" is text.
    expect((await upload(bob.token, "media1", new TextEncoder().encode("hello"), "x.png", "image/png")).body.type).toBe("text/plain");
    // Outsiders can't upload into the workspace.
    const eve = await bootstrap("media1-eve", 1);
    expect((await upload(eve.token, "media1", mp4(), "x.mp4")).status).toBe(404);

    const posted = await call(bob.token, "POST", "/v1/chat/media1/channels/general/messages", {
      message: "our launch :rocket:",
      attachments: [{ name: "renamed.exe", url: video.body.url, size: 1, type: "text/html", width: 1280, height: 720, duration: 12.34, poster: poster.body.url, evil: "x" }],
    });
    expect(posted.status).toBe(200);
    const att = posted.body.attachments[0];
    expect(att).toEqual({ name: "clip.mp4", url: video.body.url, size: 4096, type: "video/mp4", width: 1280, height: 720, duration: 12, poster: poster.body.url });
    expect(posted.body.attachment).toEqual(att);

    // Bound to the message: owned by the workspace owner (who pays downloads), kept with it.
    const rows = (await E.DB.prepare("SELECT id, topic, owner_account_id, message_id FROM files WHERE id IN (?, ?)").bind(video.body.id, poster.body.id).all<Json>()).results;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ topic: "@media1/c_general", owner_account_id: owner.account_id, message_id: posted.body.id });
    // Two files: two attachment_upload charges on top of the post.
    const prices = (await (await SELF.fetch(`${BASE}/v1/prices`)).json()) as Json;
    const upload1 = Math.ceil(prices.skus.attachment_upload.price_nanos.standard / 1000);
    expect(Number(posted.headers.get("x-cost-micros"))).toBeGreaterThanOrEqual(2 * upload1);

    // An upload can't be attached twice, and another member's upload stays a plain link.
    const again = await call(owner.token, "POST", "/v1/chat/media1/channels/general/messages", { attachments: [{ name: "x", url: video.body.url }] });
    expect(again.body.attachments[0]).toEqual({ name: "x", url: video.body.url });
    expect((await E.DB.prepare("SELECT message_id FROM files WHERE id = ?").bind(video.body.id).first<Json>())!.message_id).toBe(posted.body.id);

    // History shows the attachments; deleting the message deletes the files.
    const hist = await call(owner.token, "GET", "/v1/chat/media1/channels/general/messages");
    expect(hist.body.messages.find((m: Json) => m.id === posted.body.id).attachments[0].poster).toBe(poster.body.url);
    expect((await call(bob.token, "DELETE", `/v1/chat/media1/channels/general/messages/${posted.body.id}`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect((await E.DB.prepare("SELECT COUNT(*) AS n FROM files WHERE id IN (?, ?)").bind(video.body.id, poster.body.id).first<Json>())!.n).toBe(0);
    expect(await E.FILES.get(`att/${video.body.id}`)).toBeNull();
  });

  it("serves byte ranges for players and SVG only as a download", async () => {
    const { bob } = await workspace("media2");
    const bytes = mp4();
    const video = await upload(bob.token, "media2", bytes, "clip.mp4", "video/mp4");
    const get = (range?: string) => SELF.fetch(video.body.url, range ? { headers: { range } } : {});

    const whole = await get();
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes);

    const part = await get("bytes=100-199");
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/4096");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(bytes.subarray(100, 200));
    const tail = await get("bytes=-10");
    expect(tail.headers.get("content-range")).toBe("bytes 4086-4095/4096");
    expect(new Uint8Array(await tail.arrayBuffer())).toEqual(bytes.subarray(4086));
    const open = await get("bytes=4000-");
    expect(open.headers.get("content-range")).toBe("bytes 4000-4095/4096");
    await open.body?.cancel();
    expect((await get("bytes=5000-")).status).toBe(416);

    const svg = await upload(bob.token, "media2", new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "x.svg", "image/svg+xml");
    expect(svg.body.type).toBe("image/svg+xml");
    const r = await SELF.fetch(svg.body.url);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("content-disposition")).toMatch(/^attachment;/);
    await r.body?.cancel();
  });

  it("makes image thumbnails once and keeps them with the file", async () => {
    const { bob } = await workspace("media3");
    const img = await upload(bob.token, "media3", await png(800, 600), "big.png", "image/png");
    const r = await SELF.fetch(`${img.body.url}?w=320`);
    expect(r.status).toBe(200);
    const thumb = new Uint8Array(await r.arrayBuffer());
    expect(r.headers.get("content-type")).toBe("image/webp");
    expect(imageSize(thumb)).toEqual({ width: 320, height: 240 });
    expect(await E.FILES.get(`thumb/${img.body.id}/320`)).not.toBeNull();
    // Widths other than the offered ones get the original.
    const other = await SELF.fetch(`${img.body.url}?w=123`);
    expect(other.headers.get("content-type")).toBe("image/png");
    await other.body?.cancel();
  });
});

describe("custom emoji", () => {
  it("adds, lists, reacts with and removes workspace emoji", async () => {
    const { owner, bob } = await workspace("emoji1");
    const added = await putEmoji(bob.token, "emoji1", "partyparrot", await png(64, 64));
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ name: "partyparrot", type: "image/png", created_by: "bob" });
    const img = await SELF.fetch(added.body.url);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toContain("immutable");
    await img.body?.cancel();

    expect((await putEmoji(bob.token, "emoji1", "partyparrot", await png(8, 8))).status).toBe(409); // taken
    expect((await putEmoji(bob.token, "emoji1", "tada", await png(8, 8))).status).toBe(409); // a standard emoji
    expect((await putEmoji(bob.token, "emoji1", "Bad Name", await png(8, 8))).status).toBe(400);
    expect((await putEmoji(bob.token, "emoji1", "huge", await png(200, 200))).status).toBe(400);
    expect((await putEmoji(bob.token, "emoji1", "text", new TextEncoder().encode("nope"))).status).toBe(400);

    const list = await call(owner.token, "GET", "/v1/chat/emoji1/emoji");
    expect(list.body.emoji).toEqual([expect.objectContaining({ name: "partyparrot", url: added.body.url, created_by: "bob" })]);

    const post = await call(owner.token, "POST", "/v1/chat/emoji1/channels/general/messages", { message: "ship it :partyparrot:" });
    expect((await call(bob.token, "PUT", `/v1/chat/emoji1/channels/general/messages/${post.body.id}/reactions/${encodeURIComponent(":partyparrot:")}`)).status).toBe(200);
    const m = await call(owner.token, "GET", `/v1/chat/emoji1/channels/general/messages/${post.body.id}`);
    expect(m.body.reactions).toEqual([{ emoji: ":partyparrot:", count: 1, accounts: [bob.account_id] }]);

    // The creator or an admin removes it; its image goes too.
    const carol = await bootstrap("emoji1-carol", 1);
    const inv = await call(owner.token, "POST", "/v1/chat/emoji1/invites", {});
    await call(carol.token, "POST", "/v1/chat/emoji1/join", { code: inv.body.code, handle: "carol" });
    expect((await call(carol.token, "DELETE", "/v1/chat/emoji1/emoji/partyparrot")).status).toBe(403);
    expect((await call(owner.token, "DELETE", "/v1/chat/emoji1/emoji/partyparrot")).status).toBe(200);
    expect((await call(owner.token, "GET", "/v1/chat/emoji1/emoji")).body.emoji).toEqual([]);
    expect((await SELF.fetch(added.body.url)).status).toBe(404);
  });

  it("keeps guests from adding emoji and deletes emoji with the workspace", async () => {
    const { owner } = await workspace("emoji2");
    const guest = await bootstrap("emoji2-guest", 1);
    const inv = await call(owner.token, "POST", "/v1/chat/emoji2/invites", { role: "guest" });
    await call(guest.token, "POST", "/v1/chat/emoji2/join", { code: inv.body.code, handle: "guest" });
    expect((await putEmoji(guest.token, "emoji2", "nope", await png(8, 8))).status).toBe(403);
    const added = await putEmoji(owner.token, "emoji2", "logo", await png(32, 32));
    expect((await call(owner.token, "DELETE", "/v1/chat/emoji2")).status).toBe(200);
    expect((await SELF.fetch(added.body.url)).status).toBe(404);
  });
});

describe("link previews", () => {
  it("are off unless the operator turns them on", async () => {
    const { bob } = await workspace("unfurl1");
    const r = await call(bob.token, "GET", `/v1/chat/unfurl1/unfurl?url=${encodeURIComponent("https://example.com/")}`);
    expect(r.status).toBe(403);
    expect(r.body.message).toContain("link_unfurl");
  });

  it("refuse internal and private targets", () => {
    for (const bad of ["ftp://example.com/", "http://localhost/", "http://127.0.0.1/", "http://10.1.2.3/x", "http://192.168.0.1/", "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[fd00::1]/", "http://intranet/", "http://db.internal/", "http://example.com:8080/", "http://user:pw@example.com/", "http://2130706433/"]) {
      expect(unfurlRefusal(bad), bad).not.toBeNull();
    }
    for (const ok of ["https://example.com/a?b=c", "http://8.8.8.8/", "https://sub.example.co.uk:443/"]) expect(unfurlRefusal(ok), ok).toBeNull();
  });

  it("read Open Graph, Twitter and HTML tags", () => {
    const p = parsePreview(`<html><head><title>Fallback &amp; title</title>
      <meta property="og:title" content="Launch day"><meta name='description' content='The &quot;big&quot; one'>
      <meta property="og:site_name" content="Acme"><meta property="og:image" content="/img/card.png"></head></html>`, "https://acme.test/blog/launch");
    expect(p).toEqual({ url: "https://acme.test/blog/launch", title: "Launch day", description: 'The "big" one', site_name: "Acme", image: "https://acme.test/img/card.png" });
    expect(parsePreview("<title>Only a title</title>", "https://x.test/")).toEqual({ url: "https://x.test/", title: "Only a title" });
  });

  it("follow redirects only to allowed hosts", async () => {
    const pages: Record<string, Response> = {};
    const fetcher = (async (u: string) => pages[u]?.clone() ?? new Response("nope", { status: 404 })) as unknown as typeof fetch;
    pages["https://short.test/a"] = new Response(null, { status: 301, headers: { location: "https://long.test/page" } });
    pages["https://long.test/page"] = new Response("<title>Long page</title>", { headers: { "content-type": "text/html; charset=utf-8" } });
    pages["https://evil.test/r"] = new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
    pages["https://img.test/x"] = new Response("GIF89a", { headers: { "content-type": "image/gif" } });
    expect(await fetchPreview("https://short.test/a", fetcher)).toEqual({ url: "https://long.test/page", title: "Long page" });
    await expect(fetchPreview("https://evil.test/r", fetcher)).rejects.toThrow(/private/);
    await expect(fetchPreview("https://img.test/x", fetcher)).rejects.toThrow(/HTML/);
  });
});

describe("media helpers", () => {
  it("sniff types and image sizes", async () => {
    const t = (s: string) => new TextEncoder().encode(s);
    expect(sniffType(await png(3, 2))).toBe("image/png");
    expect(imageSize(await png(3, 2))).toEqual({ width: 3, height: 2 });
    expect(sniffType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffType(t("GIF89a\x10\x00\x20\x00"))).toBe("image/gif");
    expect(imageSize(t("GIF89a\x10\x00\x20\x00"))).toEqual({ width: 16, height: 32 });
    expect(sniffType(mp4())).toBe("video/mp4");
    expect(sniffType(mp4(), "audio/mp4")).toBe("audio/mp4");
    expect(sniffType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm")).toBe("audio/webm");
    expect(sniffType(t("OggS\0\0"))).toBe("audio/ogg");
    expect(sniffType(t("ID3\x04"))).toBe("audio/mpeg");
    expect(sniffType(t("%PDF-1.7"))).toBe("application/pdf");
    expect(sniffType(new Uint8Array([0, 1, 2, 3, 0]))).toBe("application/octet-stream");
  });

  it("parse ranges", () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange("bytes=0-9", 100)).toEqual({ offset: 0, length: 10 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ offset: 90, length: 10 });
    expect(parseRange("bytes=-5", 100)).toEqual({ offset: 95, length: 5 });
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
  });

  it("generates valid SigV4 R2 presigned PUT URLs", async () => {
    const url = await presignR2Put(
      { accountId: "acct123", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secret-key", bucket: "subetha-files" },
      "att/01testfileid",
      900,
      new Date("2026-12-13T12:00:00Z"),
    );
    const u = new URL(url);
    expect(u.origin).toBe("https://acct123.r2.cloudflarestorage.com");
    expect(u.pathname).toBe("/subetha-files/att/01testfileid");
    expect(u.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(u.searchParams.get("X-Amz-Credential")).toBe("AKIAEXAMPLE/20261213/auto/s3/aws4_request");
    expect(u.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(u.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(u.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("presigned direct uploads (large_media)", () => {
  it("presigns, streams directly to R2, completes with type sniffing, attaches to a message, and enforces large_media", async () => {
    const { owner, bob } = await workspace("large1");
    const video = mp4();

    // Presign a video upload.
    const pre = await call(bob.token, "POST", "/v1/chat/large1/uploads/presign", {
      name: "demo.mp4",
      content_type: "video/mp4",
      size: video.length,
    });
    expect(pre.status).toBe(201);
    expect(pre.body).toMatchObject({ name: "demo.mp4", method: "PUT", mode: "direct" });

    // Tampered signature is rejected.
    const badPut = await SELF.fetch(`${pre.body.upload_url}x`, { method: "PUT", headers: pre.body.headers, body: video });
    expect(badPut.status).toBe(401);

    // Completing before bytes are uploaded fails.
    expect((await call(bob.token, "POST", `/v1/chat/large1/uploads/${pre.body.id}/complete`, {})).status).toBe(400);

    // Direct streaming PUT succeeds without Bearer header.
    const put = await SELF.fetch(pre.body.upload_url, { method: "PUT", headers: pre.body.headers, body: video });
    expect(put.status).toBe(200);

    // Complete verifies bytes in R2, sniffs video/mp4, and returns a standard ChatUpload.
    const done = await call(bob.token, "POST", `/v1/chat/large1/uploads/${pre.body.id}/complete`, {});
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ id: pre.body.id, name: "demo.mp4", type: "video/mp4", size: video.length });

    // Attach to a channel message normally.
    const posted = await call(bob.token, "POST", "/v1/chat/large1/channels/general/messages", {
      message: "watch this",
      attachments: [{ url: done.body.url }],
    });
    expect(posted.status).toBe(200);
    expect(posted.body.attachments).toEqual([expect.objectContaining({ name: "demo.mp4", type: "video/mp4", size: video.length })]);

    // When large_media is forbidden, presigning > 5 MB is refused with 403 mechanism_off.
    expect((await call(owner.token, "PUT", "/v1/chat/large1/policy", { mechanisms: { large_media: "forbid" } })).status).toBe(200);
    const big = await call(bob.token, "POST", "/v1/chat/large1/uploads/presign", {
      name: "huge.mp4",
      content_type: "video/mp4",
      size: 20 * 1024 * 1024,
    });
    expect(big.status).toBe(403);
    expect(big.body.mechanism).toBe("large_media");
  });
});
