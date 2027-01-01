// ntfy-compatible publish and subscribe (spec §8): publishing, files, streams and polls, and the
// catch-all topic route, which is registered last.
import { fileQueries } from "./file-queries.ts";
import { deleteMessageAttachments, discardAttachment, recordAttachment, storeAttachment } from "./attachments.ts";
import { bindUploads, parseRange, servesInline, thumbnail } from "./file-store.ts";
import { parseChatTopic } from "@subetha/sdk/chat";
import { isWorkspace, NO_ROOM } from "./chat/route-helpers.ts";
import { canonicalize, isTopic, validateEnvelope, ulid, type Envelope, type Json } from "@subetha/sdk/protocol";
import { actionPriceMicros, tierFor } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountTier, accountTransportsOf, autoCreateOwnerFor, getAccount, recordTopic } from "./accounts.ts";
import { deviceQueries } from "./device-queries.ts";
import { callerOf, scopeAllows } from "./auth.ts";
import { sha256Hex } from "./crypto.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub, type SubscribeParams } from "./durable/topic.ts";
import { ApiError, reviveError, unwrap } from "./errors.ts";
import { isBareName, parseFilter, parseHeaderPublish, parseJsonPublish, parseTopicPath, type ParsedPublish } from "./ntfy.ts";
import { mcpInternalSecret } from "./mcp-inprocess.ts";
import { carriedMessage } from "./device-message.ts";
import { parseTraceContext } from "./trace-context.ts";
import { requireDbaGrant } from "./dba.ts";
import { nameOwner } from "./names.ts";
import { RESERVED_NAMES } from "./reserved-names.ts";
import { runTransform } from "./transform-run.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { streamTopics, type StreamFormat } from "./stream.ts";
import { checkRelayCircuit } from "./cron.ts";
import { principal, type App, type C } from "./http.ts";
import { isChatPage, isDocsIndexPath, isImmutableSdkPath } from "./site-paths.ts";
import { resolveMeList, resolveEnvelopeTopic } from "./me-topic.ts";

export async function doPublish(c: C, parsed: ParsedPublish): Promise<Response> {
  const asked = await principal(c);
  // A device message may authorize its own publish; one sent with a credential is just its text.
  const carried = asked.kind === "anonymous" ? await carriedMessage(c.env, parsed) : null;
  const p = carried ? carried.principal : asked;
  const env = parsed.envelope;
  await resolveEnvelopeTopic(c.env, p, env);
  if (!isTopic(env.topic)) throw new ApiError("invalid_topic");
  if (p.kind === "token" && !scopeAllows(p.scopes, "publish", env.topic)) throw new ApiError("forbidden", "token lacks publish scope for this topic");
  requireDbaGrant(p, "publish", env.topic);
  const problems = validateEnvelope(env);
  if (problems.length) throw new ApiError("invalid_message", problems.join("; "));
  if (!parsed.dryRun) {
    const relayCircuit = await checkRelayCircuit(c.env);
    if (relayCircuit) throw new ApiError("provider_unavailable", `relay circuit breaker is active: ${relayCircuit}`);
  }
  // If the message carries an enrolled device signature, ensure that device has not been revoked or paused.
  if (env.sig && typeof env.sender === "string") {
    const dev = await deviceQueries.senderStatusById(c.env.DB).bind(env.sender).first<{ paused: number; revoked_at: number | null }>();
    if (dev?.revoked_at) throw new ApiError("forbidden", "sender device has been revoked");
    if (dev?.paused) throw new ApiError("topic_paused", "sender device is paused");
  }
  const caller = callerOf(p);
  // Pre-check payer balance BEFORE writing attachment bytes to R2 (PRINCIPLES.md §4.3.2),
  // so unfunded or unauthorized attachment publishes never incur an unpaid R2 Class A write.
  if (parsed.file && !parsed.dryRun) {
    if (!c.env.FILES) throw new ApiError("unsupported", "attachments are not enabled");
    if (caller.accountId) {
      const acct = await getAccount(c.env, caller.accountId);
      if (acct?.paused) throw new ApiError("topic_paused", "account is paused");
      const tier = tierFor(PRICES, acct?.topups_12mo_micros ?? 0);
      const minCost = actionPriceMicros(PRICES, "publish", tier) + actionPriceMicros(PRICES, "attachment_upload", tier);
      const bal = await accountStub(c.env, caller.accountId).balance();
      if (bal.available < minCost) {
        throw new ApiError("insufficient_balance", undefined, { shortfall_usd_micros: minCost - bal.available, required_microdollars: minCost });
      }
    } else {
      const meta = await topicStub(c.env, env.topic).getMeta();
      if (!meta || !meta.policy.public_publish) throw new ApiError("unauthorized", "authentication required to publish to this topic");
      const ownerAcct = await getAccount(c.env, meta.owner);
      if (ownerAcct?.paused || meta.policy.paused) throw new ApiError("topic_paused");
      const tier = tierFor(PRICES, ownerAcct?.topups_12mo_micros ?? 0);
      const minCost = actionPriceMicros(PRICES, "publish", tier) + actionPriceMicros(PRICES, "attachment_upload", tier);
      const bal = await accountStub(c.env, meta.owner).balance();
      if (bal.available < minCost) {
        throw new ApiError("no_funded_owner", "topic owner cannot cover this anonymous publish", { shortfall_usd_micros: minCost - bal.available, required_microdollars: minCost, payer: "topic_owner" });
      }
    }
  }
  // Attachments go to R2 once funding is verified; discarded if the publish is later refused.
  let fileId: string | null = null;
  if (parsed.file) {
    const stored = await storeAttachment(c.env, parsed.file, parsed.dryRun);
    fileId = stored.fileId;
    env.attachment = stored.attachment;
  }
  if (carried && !parsed.dryRun) await carried.claim();
  const bodyHash = await sha256Hex(canonicalize({ ...env, route: parsed.route, file: parsed.file ? await sha256Hex(parsed.file.bytes) : undefined } as unknown as Json));
  let result;
  let transform: Record<string, unknown> | null = null;
  try {
    const room = parseChatTopic(env.topic);
    const chatWorkspace = !!room && (await isWorkspace(c.env, room.workspace));
    const autoOwner = chatWorkspace ? null : await autoCreateOwnerFor(c.env, caller.accountId, env.topic);
    const autoOwnerAcct = autoOwner ? await getAccount(c.env, autoOwner) : null;
    const autoAccountTransports = autoOwner ? accountTransportsOf(autoOwnerAcct) : undefined;
    const autoCreateTier = autoOwner ? tierFor(PRICES, autoOwnerAcct?.topups_12mo_micros ?? 0) : undefined;
    const input = {
      envelope: env,
      caller,
      autoCreateOwner: autoOwner,
      autoCreateAccountTransports: autoAccountTransports,
      autoCreateTier,
      autoCreateAccountPaused: !!autoOwnerAcct?.paused,
      mustExist: chatWorkspace ? NO_ROOM : undefined,
      idempotencyKey: parsed.idempotencyKey,
      bodyHash,
      dryRun: parsed.dryRun,
      attachmentBytes: parsed.file?.bytes.length ?? (parsed.uploads?.bytes || undefined),
      attachmentCount: parsed.uploads?.ids.length,
      route: parsed.route,
      ...(carried ? { attestedFrom: carried.from } : {}),
      ...(parseTraceContext(c.req.raw.headers) ? { traceContext: parseTraceContext(c.req.raw.headers) } : {}),
    };
    const stub = topicStub(c.env, env.topic);
    result = unwrap(await stub.publish({ ...input, transform: "ask" }));
    if (result.needs_transform) {
      // The topic's model transform (transforms.ts) runs here, outside its TopicDO, then the
      // rewritten message is published with the original request's idempotency hash.
      const asked = result.needs_transform;
      const done = await runTransform(c.env, env.topic, result.message, asked);
      if (done.reject) throw done.reject;
      transform = done.note;
      result = unwrap(await stub.publish({ ...input, envelope: done.envelope, transformed: done.note }));
      // The owner was charged for the transform too, so it counts in their X-Cost-Micros as in the quote.
      const charged = done.note.subetha_microdollars;
      if (caller.accountId === asked.owner && typeof charged === "number") result = { ...result, cost_micros: result.cost_micros + charged };
    }
  } catch (e) {
    if (fileId && !parsed.dryRun) await discardAttachment(c.env, fileId);
    throw e;
  }
  if (fileId && !parsed.dryRun) await recordAttachment(c.env, fileId, parsed.file!, env.topic, result);
  // Uploads named by the message now belong to it.
  if (parsed.uploads?.ids.length && !parsed.dryRun && !result.duplicate && result.message.id) {
    const meta = await topicStub(c.env, env.topic).getMeta();
    const expires = result.store_until ?? result.message.expires ?? Math.floor(Date.now() / 1000) + 12 * 3600;
    await bindUploads(c.env, parsed.uploads.ids, env.topic, meta!.owner, result.message.id, expires);
  }
  // A chat delete purged messages: their uploaded files go too (spec/chat.md §3.3).
  if (result.purged?.length) c.executionCtx.waitUntil(deleteMessageAttachments(c.env, env.topic, result.purged));
  if (result.created_topic) c.executionCtx.waitUntil(recordTopic(c.env, { name: env.topic, owner: caller.accountId!, policy: {}, created_at: Date.now() }));
  const headers: Record<string, string> = { "x-cost-micros": String(result.cost_micros), "x-message-id": result.message.id ?? "", ...(transform ? { "x-transform": transform.ok ? "ok" : `failed; reason=${String(transform.reason)}` } : {}) };
  if (result.dry_run) return c.json({ dry_run: true, operation: "publish", price_microdollars: result.cost_micros, estimate_usd_micros: result.cost_micros, plan: result.plan, ...(result.retention_nanos !== undefined ? { retention_usd_nanos: result.retention_nanos } : {}), ...(result.forwards ? { forwards: result.forwards.map(({ retention_nanos, ...f }) => ({ ...f, ...(retention_nanos !== undefined ? { retention_usd_nanos: retention_nanos } : {}) })) } : {}), ...(result.forwards_truncated ? { forwards_truncated: true } : {}), message: result.message }, 200, headers);
  return c.json(result.message, 200, result.duplicate ? { ...headers, "x-duplicate": "1" } : headers);
}

async function doSubscribe(c: C, named: string[], format: string): Promise<Response> {
  const p = await principal(c);
  const topics = await resolveMeList(c.env, p, named);
  for (const t of topics) if (p.kind === "token" && !scopeAllows(p.scopes, "subscribe", t)) throw new ApiError("forbidden", `token lacks subscribe scope for ${t}`);
  for (const t of topics) requireDbaGrant(p, "subscribe", t);
  const url = new URL(c.req.url);
  // id=<message id> polls just that message (an app fetching what a trimmed push left out).
  const id = url.searchParams.get("id") || undefined;
  if (id !== undefined && (id.length > 64 || topics.length !== 1)) throw new ApiError("bad_request", "id takes one message id on one topic");
  const poll = !!id || ["1", "true", "yes"].includes(url.searchParams.get("poll") ?? "");
  const isMcp = c.req.header("x-subetha-mcp-internal") === mcpInternalSecret();
  const params: SubscribeParams = { format: format as SubscribeParams["format"], since: url.searchParams.get("since"), filter: parseFilter(url), caller: callerOf(p), poll, ...(id ? { id } : {}), ...(isMcp ? { transport: "mcp" as const } : {}) };

  if (format === "auth") {
    for (const t of topics) unwrap(await topicStub(c.env, t).checkAuth(params.caller));
    return c.json({ success: true });
  }

  if (poll) {
    const all = (await Promise.all(topics.map(async (t) => unwrap(await topicStub(c.env, t).poll(params))))).flat();
    all.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || (a.id ?? "").localeCompare(b.id ?? ""));
    if (format === "raw") return c.text(all.map((m) => (m.message ?? "").replace(/\n/g, " ")).join("\n") + (all.length ? "\n" : ""));
    if (format === "sse") return new Response(all.map((m) => `id: ${m.id}\ndata: ${JSON.stringify(m)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    return new Response(all.map((m) => JSON.stringify(m) + "\n").join(""), { headers: { "content-type": "application/x-ndjson" } });
  }

  if (format === "ws") {
    if (topics.length !== 1) throw new ApiError("bad_request", "WebSocket subscriptions take one topic");
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw new ApiError("bad_request", "expected a WebSocket upgrade");
  }
  const responses = await Promise.all(topics.map((t) => {
    const headers = new Headers(c.req.raw.headers);
    headers.set("x-subetha-subscribe", JSON.stringify(params));
    headers.set("upgrade", "websocket"); // HTTP streams read the topic over one too (stream.ts)
    return topicStub(c.env, t).fetch(new Request(c.req.url, { headers }));
  }));
  const failed = responses.find((r) => r.status !== 101 && !r.ok);
  if (failed) {
    for (const r of responses) {
      if (r !== failed) {
        r.body?.cancel().catch(() => {});
        try { r.webSocket?.accept(); r.webSocket?.close(1000, "aborted"); } catch { /* ignore */ }
      }
    }
    const text = await failed.text();
    if (text.startsWith("ApiError:")) reviveError(new Error(text));
    throw new ApiError(failed.status === 402 ? "insufficient_balance" : failed.status === 404 ? "not_found" : "forbidden", text);
  }
  if (format === "ws") return responses[0]!;
  return streamTopics(format as StreamFormat, topics.map((topic, i) => ({ topic, socket: responses[i]!.webSocket! })),
    (topic) => ({ id: ulid(), time: Math.floor(Date.now() / 1000), event: "keepalive", topic }) as Envelope);
}

export type { Envelope };

export function registerPublishRoutes(app: App) {
  app.get("/file/:id/:name?", async (c) => {
    const row = await fileQueries.byId(c.env.DB).bind(c.req.param("id")).first<{ id: string; owner_account_id: string; name: string; type: string; size: number; expires: number; topic: string }>();
    if (!row || !c.env.FILES || row.expires < Math.floor(Date.now() / 1000)) throw new ApiError("not_found", "attachment expired or not found");
    // Downloads are metered like any other request, paid by the topic owner.
    const dlTier = await accountTier(c.env, row.owner_account_id);
    const dlPrice = actionPriceMicros(PRICES, "api_request", dlTier);
    const charge = await accountStub(c.env, row.owner_account_id).charge(dlPrice, ledgerRef("dl", row.id, ulid()), null, {});
    if (!charge.ok) {
      if (charge.code === "spend_cap_exceeded") {
        if (charge.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
        throw new ApiError("spend_cap_exceeded", `spend cap reached: ${charge.cap}`, { cap: charge.cap, remaining_usd_micros: charge.remaining });
      }
      throw new ApiError("insufficient_balance", "the topic owner's balance can't cover this download", { required_microdollars: dlPrice, payer: "topic_owner" });
    }
    const inline = servesInline(row.type);
    const headers: Record<string, string> = {
      "content-type": inline ? row.type : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      // Custom emoji never change (a new image is a new file); everything else is private.
      "cache-control": row.topic.endsWith("/emoji") ? "public, max-age=604800, immutable" : "private, max-age=3600",
      "accept-ranges": "bytes",
    };
    // ?w=320|640: an image thumbnail (Cloudflare Images), reserved before transforming and settled once cached.
    const w = Number(c.req.query("w") ?? 0);
    if (w) {
      const thumb = await thumbnail(c.env, row.id, row.type, w, async () => {
        const price = actionPriceMicros(PRICES, "chat_thumbnail", dlTier);
        const ref = ledgerRef("thumb", row.id, String(w), ulid());
        const acct = accountStub(c.env, row.owner_account_id);
        const r = await acct.reserve(price, ref, null, {}, null, "sku=chat_thumbnail");
        if (!r.ok) {
          if (r.code === "spend_cap_exceeded") {
            if (r.cap === "account_paused") throw new ApiError("topic_paused", "account is paused");
            throw new ApiError("spend_cap_exceeded", `spend cap reached: ${r.cap}`, { cap: r.cap, remaining_usd_micros: r.remaining });
          }
          throw new ApiError("insufficient_balance", "the topic owner's balance can't cover a thumbnail", { required_microdollars: price, payer: "topic_owner" });
        }
        return {
          settle: async () => { await acct.settle(ref, price); },
          release: async () => { await acct.release(ref); },
        };
      });
      if (thumb) return new Response(thumb.body, { headers: { ...headers, "content-type": "image/webp", "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(row.name.replace(/\.[^.]*$/, ""))}.webp`, "accept-ranges": "none" } });
    }
    // Range requests let players seek in audio and video.
    const range = parseRange(c.req.header("range"), row.size);
    if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { "content-range": `bytes */${row.size}` } });
    const obj = await c.env.FILES.get(`att/${row.id}`, range ? { range } : {});
    if (!obj) throw new ApiError("not_found");
    if (!range) return new Response(obj.body, { headers: { ...headers, "content-length": String(obj.size) } });
    return new Response(obj.body, { status: 206, headers: { ...headers, "content-length": String(range.length), "content-range": `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}` } });
  });

  app.post("/", async (c) => {
    if (!(c.req.header("content-type") ?? "").includes("json") && !(await c.req.raw.clone().text()).trim().startsWith("{")) throw new ApiError("bad_request", "POST / expects a JSON message");
    return doPublish(c, await parseJsonPublish(c.req.raw));
  });

  app.all("*", async (c) => {
    const url = new URL(c.req.url);
    let tp = parseTopicPath(url.pathname);
    // A plain GET of a global name is the site's page of that name, unless someone owns the name.
    if (tp && isBareName(tp) && (c.req.method === "GET" || c.req.method === "HEAD") && (RESERVED_NAMES.has(tp.topics[0]!) || !(await nameOwner(c.env, tp.topics[0]!)))) tp = null;
    if (!tp) {
      // HEAD too: link checkers, uptime monitors and crawlers ask for headers only (Hono answers HEAD
      // for app.get routes, but this catch-all sees the raw method).
      if (c.env.ASSETS && (c.req.method === "GET" || c.req.method === "HEAD")) {
        // SubEtha Chat is a single-page app: its permalinks (/chat/@acme/general/<ID>) load /chat/.
        if (isChatPage(url.pathname)) return c.env.ASSETS.fetch(new Request(new URL("/chat/", url), c.req.raw));
        const res = await c.env.ASSETS.fetch(c.req.raw);
        if (res.ok && isImmutableSdkPath(url.pathname)) {
          const h = new Headers(res.headers);
          h.set("cache-control", "public, max-age=31536000, immutable");
          h.set("access-control-allow-origin", "*");
          return new Response(res.body, { status: res.status, headers: h });
        }
        if (res.ok && isDocsIndexPath(url.pathname)) {
          const h = new Headers(res.headers);
          h.set("access-control-allow-origin", "*");
          return new Response(res.body, { status: res.status, headers: h });
        }
        if (res.ok && url.pathname === "/sdk/manifest.json") {
          const h = new Headers(res.headers);
          h.set("cache-control", "public, max-age=300");
          h.set("access-control-allow-origin", "*");
          return new Response(res.body, { status: res.status, headers: h });
        }
        return res;
      }
      throw new ApiError("not_found");
    }
    const method = c.req.method;
    if ((method === "PUT" || method === "POST") && !tp.format) {
      if (tp.topics.length !== 1) throw new ApiError("bad_request", "publish to one topic at a time");
      return doPublish(c, await parseHeaderPublish(c.req.raw, tp.topics[0]!));
    }
    if (method === "GET" && tp.format) return doSubscribe(c, tp.topics, tp.format);
    if (method === "GET" && !tp.format) {
      // ntfy's "publish via GET": /<topic>/publish?message=… is not supported; browsers get the console.
      return c.redirect(`/console/#topic=${encodeURIComponent(tp.topics.join(","))}`, 302);
    }
    throw new ApiError("bad_request", `unsupported method ${method}`);
  });
}
