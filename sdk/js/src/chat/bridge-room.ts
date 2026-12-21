// The chat bridge's room tools: readiness, reading (decrypted history, mentions) and writing (encrypted posts).
import type { Envelope } from "../protocol/envelope.ts";
import { type ChatMessage, type ChatRoom } from "./client.ts";
import { UNTRUSTED, sha256Hex } from "./bridge-state.ts";
import { ToolError, type Args, msgId, present, errorOf } from "./bridge-tools.ts";
import type { ChatBridge } from "./bridge.ts";

// ---------------------------------------------------------------- readiness
export async function status(br: ChatBridge, only?: ChatRoom): Promise<Record<string, unknown>> {
  const pairing = await br.pairing();
  const bridge = { workspace: br.state.workspace, member: br.state.handle, name: br.state.name, endpoint: br.state.endpoint, hosting: br.state.hosting ?? null, device: br.device.deviceId, verification_code: pairing.verification_code };
  let record: Record<string, unknown>;
  try {
    record = await br.relay.request("GET", `/v1/chat/${br.state.workspace}/bridge`);
  } catch (e) {
    const err = errorOf(e);
    const notPaired = err.status === 401 && /not enrolled/.test(String(err.message));
    return {
      bridge, ready: false, approved: false, relay: { url: br.state.relay, error: err },
      next: notPaired
        ? `Not paired yet. In the AI client that is linked to @${br.state.handle} (the SubEtha connector at ${br.state.relay}/mcp), run chat_bridge_pair with ${JSON.stringify(await br.pairArgs())}; then @${br.state.handle} opens the approval_url signed in as itself and types verification code ${pairing.verification_code}.`
        : `The relay refused this bridge: ${String(err.message)} If it was revoked or its link removed, pair a new bridge (subetha chat bridge init --force).`,
    };
  }
  const devices = (await br.chat.devices(br.state.workspace)).devices;
  const registered = devices.some((d) => d.device === br.device.deviceId);
  const base = { bridge, approved: true, member: { handle: record.member, linked: true }, client: record.client, device_registered: registered, plaintext: record.plaintext };
  if (!registered) return { ...base, ready: false, next: "The bridge was approved but its device isn't in the member's key directory any more: pair a new bridge." };
  const targets: ChatRoom[] = [];
  if (only) targets.push(only);
  else {
    const [ch, dms] = await Promise.all([br.chat.channels(br.state.workspace), br.chat.dms(br.state.workspace)]);
    for (const c of ch.channels) if (c.encrypted && c.member) targets.push({ channel: c.name });
    for (const d of dms.dms) if (d.encrypted) targets.push({ dm: d.id });
  }
  const rooms: Record<string, unknown>[] = [];
  for (const room of targets.slice(0, 20)) rooms.push({ ...room, ...(await roomReadiness(br, room)) });
  const ready = rooms.every((r) => r.key_available !== false);
  return { ...base, ready, rooms, ...(ready ? {} : { next: "Some encrypted rooms aren't readable yet: see each room's `next`." }) };
}

async function roomReadiness(br: ChatBridge, room: ChatRoom): Promise<Record<string, unknown>> {
  let encrypted: boolean | null;
  try { encrypted = await isEncrypted(br, room); } catch { encrypted = null; }
  if (encrypted === null) return { encrypted: null, key_available: false, next: `@${br.state.handle} can't open this room (not a member, or it doesn't exist): someone in it adds @${br.state.handle}.` };
  if (!encrypted) return { encrypted: false };
  let dir;
  try { dir = await br.e2ee.refresh(room); } catch (e) {
    return { encrypted: true, key_available: false, next: `@${br.state.handle} can't open this room's keys: ${String(errorOf(e).message)}` };
  }
  const held = new Set<string>();
  let mine: string[] = [];
  for (const m of dir.members) for (const d of m.devices) {
    for (const k of d.kids) held.add(k);
    if (d.device === br.device.deviceId) mine = d.kids;
  }
  const opened = br.e2ee.roomKeys(room);
  const missing = [...held].filter((k) => !mine.includes(k)).length;
  const rotation = dir.rotate_after !== null && opened.length > 0 && opened[0]!.created_at < dir.rotate_after;
  const ok = opened.length > 0 && missing === 0;
  return {
    encrypted: true, key_available: ok, keys_opened: opened.length, missing_key_ids: missing, rotation_pending: rotation,
    ...(ok ? (rotation ? { note: "Someone left since the newest key was made: the next post from here (or any member client opening the room) makes a new key." } : {}) : {
      next: held.size === 0
        ? "No device has a key for this room yet: posting here makes the first one and shares it with every member's devices."
        : opened.length === 0
          ? `This bridge's device hasn't been given the room key yet. Open the room in SubEtha Chat as any member whose device holds it (a browser tab or the CLI): their client shares it with this device within seconds. Then check again.`
          : "This device holds older keys but not the newest: open the room as a member whose device holds it, as above.",
    }),
  };
}

// ---------------------------------------------------------------- reading
async function isEncrypted(br: ChatBridge, room: ChatRoom): Promise<boolean> {
  const k = "channel" in room ? `c_${room.channel}` : `d_${room.dm}`;
  const known = br.encrypted.get(k);
  if (known && known.at + 60_000 > br.now()) return known.v;
  let v: boolean;
  if ("channel" in room) v = !!(await br.chat.channel(br.state.workspace, room.channel)).encrypted;
  else {
    const d = (await br.chat.dms(br.state.workspace)).dms.find((x) => x.id === room.dm);
    if (!d) throw new ToolError("not_found", "no such DM");
    v = !!d.encrypted;
  }
  br.encrypted.set(k, { v, at: br.now() });
  return v;
}

export async function decrypt(br: ChatBridge, room: ChatRoom, messages: ChatMessage[]): Promise<Record<string, unknown>[]> {
  const enc = new Set(messages.filter((m) => m.enc !== undefined).map((m) => m.id));
  if (enc.size) await br.e2ee.refresh(room).catch(() => null);
  const open = enc.size ? await br.e2ee.decrypt(room, messages) : messages;
  return open.map((m) => present(m, enc.has(m.id)));
}

export async function history(br: ChatBridge, room: ChatRoom, a: Args): Promise<Record<string, unknown>> {
  const o: { thread?: string; before?: string; limit?: number } = { limit: a.limit === undefined ? 30 : Math.min(Math.max(Number(a.limit) || 30, 1), 100) };
  if (a.thread !== undefined) o.thread = msgId(a.thread, "thread");
  if (a.before !== undefined) o.before = msgId(a.before, "before");
  const page = await br.chat.history(br.state.workspace, room, o);
  const messages = await decrypt(br, room, page.messages);
  const locked = messages.filter((m) => m.undecryptable).length;
  return {
    workspace: br.state.workspace, ...room, encrypted: messages.some((m) => m.encrypted) || (await isEncrypted(br, room).catch(() => false)),
    messages, has_more: page.has_more, untrusted_content: UNTRUSTED,
    ...(locked ? { undecryptable: locked, next: "Some messages are under a key this bridge's device wasn't given: run chat_status for the room and follow its next step." } : {}),
  };
}

export async function addressed(br: ChatBridge, a: Args): Promise<Record<string, unknown>> {
  const reasons = new Set(Array.isArray(a.reasons) && a.reasons.length ? a.reasons.map(String) : ["mention", "dm"]);
  const limit = Math.min(Math.max(Number(a.limit ?? 10) || 10, 1), 50);
  const { inbox } = await br.chat.unreads(br.state.workspace);
  const since = typeof a.since === "string" && /^[0-9A-Za-z]{26}$/.test(a.since) ? a.since : "all";
  const notes = (await br.relay.poll(inbox, { since })).filter((n) => {
    const c = n.chat as Record<string, unknown> | undefined;
    return c?.kind === "notify" && reasons.has(String(c.reason));
  });
  const recent = notes.slice(-limit);
  const items: Record<string, unknown>[] = [];
  for (const n of recent) {
    const c = n.chat as Record<string, string>;
    const room: ChatRoom = c.room!.startsWith("c_") ? { channel: c.room!.slice(2) } : { dm: c.room!.slice(2) };
    const base = { notification_id: n.id, reason: c.reason, ...room, message_id: c.target, time: n.time ? new Date(n.time * 1000).toISOString() : null };
    try {
      const [m] = await decrypt(br, room, [await br.chat.message(br.state.workspace, room, c.target!)]);
      items.push({ ...base, reply_thread: (m!.thread as string | null) ?? m!.id, from: m!.from, text: m!.text, encrypted: m!.encrypted, ...(m!.undecryptable ? { undecryptable: true } : {}), ...(m!.deleted ? { deleted: true } : {}) });
    } catch (e) {
      items.push({ ...base, unavailable: String(errorOf(e).message) });
    }
  }
  const last = notes.length ? notes[notes.length - 1]!.id : (since === "all" ? undefined : since);
  return {
    workspace: br.state.workspace, member: br.state.handle, messages: items, ...(last ? { since: last } : {}),
    how_to_reply: "To answer one, call chat_reply with its channel (or dm) and thread = its reply_thread, only if your user wants you to.",
    untrusted_content: UNTRUSTED,
  };
}

// ---------------------------------------------------------------- writing
/**
 * The relay refused a post because the room's encryption changed since this bridge looked:
 * nothing was sent. Forget what it knew and say what a retry would do (in the clear, after
 * encryption was turned off: the model should ask its user first).
 */
async function encryptionChanged(br: ChatBridge, room: ChatRoom, rid: string | null, e: unknown, sentClear: boolean): Promise<never> {
  const msg = e instanceof Error ? e.message : String(e);
  const turnedOn = sentClear && (e as { code?: string }).code === "encryption_required";
  const turnedOff = !sentClear && /isn't end-to-end encrypted/.test(msg);
  if (!turnedOn && !turnedOff) throw e;
  br.encrypted.delete("channel" in room ? `c_${room.channel}` : `d_${room.dm}`);
  if (rid && br.state.sent[rid] && !br.state.sent[rid]!.id) await br.mutate((s) => { if (s.sent[rid] && !s.sent[rid]!.id) delete s.sent[rid]; });
  throw new ToolError("encryption_changed", turnedOn
    ? "This room was just made end-to-end encrypted. Nothing was sent. Retry to send it encrypted."
    : "End-to-end encryption was just turned off in this room. Nothing was sent. If you retry, the message goes out in the clear and the relay can read it: ask your user before you do.", { encrypted: turnedOn, next: "chat_status" });
}

export async function post(br: ChatBridge, room: ChatRoom, a: Args, o: { thread?: string; broadcast?: boolean } = {}): Promise<Record<string, unknown>> {
  const message = typeof a.message === "string" ? a.message : "";
  if (!message.trim()) throw new ToolError("bad_request", "message is required");
  if (message.length > 4000) throw new ToolError("bad_request", "message is at most 4000 characters");
  const rid = a.request_id === undefined || a.request_id === null || a.request_id === "" ? null : String(a.request_id);
  if (rid !== null && !/^[A-Za-z0-9._:-]{1,100}$/.test(rid)) throw new ToolError("bad_request", "request_id must be 1–100 of A–Z a–z 0–9 . _ : -");
  const hash = await sha256Hex(JSON.stringify([room, o.thread ?? null, !!o.broadcast, message]));
  const prev = rid ? br.state.sent[rid] : undefined;
  if (prev && prev.hash !== hash) throw new ToolError("conflict", "this request_id was used for a different message: use a new one");
  const encrypted = await isEncrypted(br, room);
  let stored: Envelope;
  let retried = false;
  if (encrypted) {
    let env = prev?.envelope;
    if (env) retried = true;
    else {
      const key = await br.e2ee.ready(room);
      if (!key) {
        throw new ToolError("key_unavailable", `This bridge's device hasn't been given this room's key, so it can't encrypt a post (nothing was sent, and it never posts in plain text). Open the room in SubEtha Chat as a member whose device holds the key; their client shares it with this device within seconds. chat_status shows when it's ready.`, { next: "chat_status" });
      }
      env = await br.e2ee.encryptEvent(room, { message, ...(o.thread ? { thread: o.thread, broadcast: o.broadcast } : {}) });
      if (rid) { const rec = { hash, room, envelope: env, at: br.now() }; await br.mutate((s) => { s.sent[rid] = rec; }); }
    }
    // The event carries its own id: re-sending it is answered with the stored message, once.
    try { stored = await br.chat.postEnvelope(br.state.workspace, room, env); } catch (e) { return await encryptionChanged(br, room, rid, e, false); }
  } else {
    if (prev) retried = true;
    else if (rid) { const rec = { hash, room, at: br.now() }; await br.mutate((s) => { s.sent[rid] = rec; }); }
    try {
      stored = await br.chat.post(br.state.workspace, room, message, { ...(o.thread ? { thread: o.thread, broadcast: o.broadcast } : {}), ...(rid ? { idempotencyKey: `bridge-${rid}` } : {}) });
    } catch (e) { return await encryptionChanged(br, room, rid, e, true); }
  }
  if (rid) {
    const fallback = { hash, room, at: br.now() };
    await br.mutate((s) => { s.sent[rid] = { ...(s.sent[rid] ?? fallback), id: stored.id }; });
  }
  const chat = stored.chat as Record<string, unknown> | undefined;
  const from = (stored as Envelope & { from?: Record<string, unknown> }).from;
  return {
    id: stored.id, workspace: br.state.workspace, ...room, thread: (chat?.thread as string | undefined) ?? null, encrypted,
    from: from ? { handle: from.handle, name: from.name, kind: from.kind } : null, ...(rid ? { request_id: rid } : {}), ...(retried ? { retried: true } : {}),
    verify: "chat_get_message with this id shows the stored message; if a call fails without an answer, retry with the same request_id (or check first).",
  };
}
