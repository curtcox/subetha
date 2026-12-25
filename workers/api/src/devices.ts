// Devices and device-signed requests (PLAN §9). Devices enroll at devicebasedauth.org (dba.ts):
// the owner approves them there, and their DBA credentials for subetha.us act as the account's
// devices. A DBA device may also attach an Ed25519 signing key (POST /v1/devices/dba), which E2EE
// topic keys are wrapped to and which signs requests and messages as below; revoking the DBA
// credential at devicebasedauth.org stops the key too. subetha's own device-code flow and direct
// registration are retired (410).
//
// Signed requests (spec §8.1) carry:
//   X-Device-Id: dev_…            (Ed25519 public key, spec §1.3)
//   X-Device-Time: <unix seconds> (±300 s)
//   X-Device-Nonce: 16–64 random base64url chars (single use)
//   X-Device-Signed-Headers: x-device-id,x-device-time,x-device-nonce,content-type,x-title,…
//   X-Device-Signature: base64url(Ed25519("subetha-req-v2\n" + METHOD + "\n" + host + "\n" +
//     path?query + "\n" + hex(sha256(body)) + ("\n" + name + ":" + value for each signed header)))
// Every content or routing header present (COVERED_REQUEST_HEADERS) must be signed. The host
// binds a signature to one deployment (a staging signature isn't valid in production).
//
// The older subetha-req-v1 form (no X-Device-Signed-Headers; time and nonce in fixed positions)
// is still accepted for requests that carry no covered header, so it can't be used to alter a
// request's content or routing.
import type { Context, Hono } from "hono";
import { base64urlDecode, COVERED_REQUEST_HEADERS, DEVICE_ID_RE, parseSignedHeaders, publicKeyFromDeviceId, requestSigningInputV2, utf8, type Transport } from "@subetha/sdk/protocol";
import { audit } from "./accounts.ts";
import { deviceQueries } from "./device-queries.ts";
import { topicQueries } from "./topic-queries.ts";
import { actorOf, requireAccount, requireAdmin, validateTransports } from "./auth.ts";
import { attachedCredentialRevoked, seenLongAgo } from "./dba.ts";
import { authenticateBridge } from "./chat/bridges.ts";
import { deleteDeviceEndpoints } from "./notify.ts";
import { sha256Hex } from "./crypto.ts";
import { ApiError } from "./errors.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import type { Env, Principal } from "./types.ts";
import type { PrincipalFn, Vars } from "./http.ts";


const REQ_DOMAIN = "subetha-req-v1\n";
const ENROLL_DOMAIN = "subetha-enroll-v1\n";
const SKEW_S = 300;

async function ed25519Verify(deviceId: string, sigB64: string, data: string): Promise<boolean> {
  try {
    const pk = publicKeyFromDeviceId(deviceId);
    const sig = base64urlDecode(sigB64);
    if (sig.length !== 64) return false;
    const key = await crypto.subtle.importKey("raw", pk as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, utf8.encode(data) as BufferSource);
  } catch {
    return false;
  }
}

export async function requestSigningInput(method: string, url: string, time: string, nonce: string, body: Uint8Array): Promise<string> {
  const u = new URL(url);
  return `${REQ_DOMAIN}${method.toUpperCase()}\n${u.host}\n${u.pathname}${u.search}\n${time}\n${nonce}\n${await sha256Hex(body)}`;
}

/** The signing input for a v2 request, or for a v1 request with no covered headers. Throws if neither. */
async function signingInput(req: Request, time: string, nonce: string, body: Uint8Array): Promise<string> {
  const list = req.headers.get("x-device-signed-headers");
  if (list === null) {
    for (const [n] of req.headers) {
      if (COVERED_REQUEST_HEADERS.has(n)) throw new ApiError("unauthorized", `${n} isn't covered by a subetha-req-v1 signature; sign with subetha-req-v2`);
    }
    return requestSigningInput(req.method, req.url, time, nonce, body);
  }
  const names = parseSignedHeaders(list);
  if (typeof names === "string") throw new ApiError("unauthorized", `bad X-Device-Signed-Headers: ${names}`);
  const signed = new Set(names);
  for (const [n] of req.headers) {
    if (COVERED_REQUEST_HEADERS.has(n) && !signed.has(n)) throw new ApiError("unauthorized", `${n} must be signed (X-Device-Signed-Headers)`);
  }
  const pairs: [string, string][] = [];
  for (const n of names) {
    const v = req.headers.get(n);
    if (v === null) throw new ApiError("unauthorized", `signed header ${n} is missing`);
    pairs.push([n, v]);
  }
  return requestSigningInputV2(req.method, req.url, body, pairs);
}

/** Returns a device principal for a correctly signed request from an enrolled device, null if unsigned. */
export async function authenticateDevice(req: Request, env: Env, nowSec = Math.floor(Date.now() / 1000)): Promise<Principal | null> {
  const id = req.headers.get("x-device-id");
  if (!id) return null;
  const time = req.headers.get("x-device-time") ?? "";
  const sig = req.headers.get("x-device-signature") ?? "";
  const nonce = req.headers.get("x-device-nonce") ?? "";
  if (!DEVICE_ID_RE.test(id) || !/^\d+$/.test(time) || Math.abs(nowSec - Number(time)) > SKEW_S || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new ApiError("unauthorized", "bad device signature headers");
  const body = new Uint8Array(await req.clone().arrayBuffer());
  if (!(await ed25519Verify(id, sig, await signingInput(req, time, nonce, body)))) throw new ApiError("unauthorized", "bad device signature");
  const row = await deviceQueries.activeAuthById(env.DB).bind(id).first<{ account_id: string; paused: number; allow_transports: string | null; deny_transports: string | null; last_seen_at: number | null; dba_status_uri: string | null; dba_status_idx: number | null; dba_credential: string | null; dba_monthly_cap_micros: number | null; dba_expires_at: number | null }>();
  if (!row) {
    // Not an account device: maybe a chat bridge's key (chat/bridges.ts), acting for a linked member.
    const bridge = await authenticateBridge(req, env, id);
    if (!bridge || bridge.kind !== "device") throw new ApiError("unauthorized", "device not enrolled");
    if (!(await accountStub(env, bridge.accountId).claimNonce(`sig:${await sha256Hex(sig)}`, 2 * SKEW_S * 1000))) throw new ApiError("unauthorized", "replayed device signature");
    return bridge;
  }
  if (row.paused) throw new ApiError("topic_paused", "device is paused");
  if (row.dba_status_uri !== null && row.dba_status_idx !== null) {
    let revoked: boolean;
    try { revoked = await attachedCredentialRevoked(env, row.dba_status_uri, row.dba_status_idx); } catch { throw new ApiError("provider_unavailable", "devicebasedauth.org status list is unavailable; try again shortly"); }
    if (revoked) {
      await revokeDevice(env, row.account_id, id, `device:${id}`, "devicebasedauth.org");
      throw new ApiError("unauthorized", "device credential was revoked at devicebasedauth.org");
    }
  }
  if (row.dba_status_uri !== null && (!row.dba_expires_at || row.dba_expires_at <= nowSec * 1000)) {
    throw new ApiError("unauthorized", "attach this signing key again with a current DBA credential to confirm its budget and expiry", { reason: "dba_reapproval_required" });
  }
  if (!(await accountStub(env, row.account_id).claimNonce(`sig:${await sha256Hex(sig)}`, 2 * SKEW_S * 1000))) throw new ApiError("unauthorized", "replayed device signature");
  if (seenLongAgo(row.last_seen_at)) deviceQueries.updateLastSeen(env.DB).bind(Date.now(), id).run().catch(() => {});
  return {
    kind: "device",
    accountId: row.account_id,
    deviceId: id,
    expiresAt: row.dba_expires_at,
    ...(row.dba_credential ? { dbaSpend: { credentialId: row.dba_credential, monthlySpendMicros: row.dba_monthly_cap_micros } } : {}),
    transports: row.allow_transports ? (JSON.parse(row.allow_transports) as Transport[]) : null,
    denyTransports: row.deny_transports ? (JSON.parse(row.deny_transports) as Transport[]) : null,
  };
}

/** Name and capabilities are stored per device; keep them small (they're user-supplied). */
function deviceFields(body: { name?: unknown; capabilities?: unknown }): { name: string; capabilities: string } {
  const name = typeof body.name === "string" ? body.name.slice(0, 64) : "";
  const caps = body.capabilities ?? [];
  if (!Array.isArray(caps) || caps.length > 32 || !caps.every((x) => typeof x === "string" && x.length <= 32)) {
    throw new ApiError("bad_request", "capabilities must be at most 32 strings of up to 32 characters");
  }
  return { name, capabilities: JSON.stringify(caps) };
}

/** Checks an enrollment proof (the device signs "subetha-enroll-v1\n<id>\n<time>" with its key). */
async function checkProof(body: { device_id?: string; time?: number; proof?: string }): Promise<string> {
  const id = body.device_id ?? "";
  const now = Math.floor(Date.now() / 1000);
  if (!DEVICE_ID_RE.test(id) || typeof body.time !== "number" || Math.abs(now - body.time) > SKEW_S || !body.proof) {
    throw new ApiError("bad_request", "device_id, time, and proof are required (see enrollmentProof in the SDKs)");
  }
  try { publicKeyFromDeviceId(id); } catch { throw new ApiError("bad_request", "non-canonical device id"); }
  if (!(await ed25519Verify(id, body.proof, `${ENROLL_DOMAIN}${id}\n${body.time}`))) throw new ApiError("unauthorized", "bad proof");
  return id;
}

function publicDevice(d: Record<string, unknown>) {
  return {
    id: d.id,
    name: d.name,
    capabilities: JSON.parse((d.capabilities as string) || "[]"),
    paused: !!d.paused,
    allow_transports: d.allow_transports ? JSON.parse(d.allow_transports as string) : null,
    deny_transports: d.deny_transports ? JSON.parse(d.deny_transports as string) : null,
    created_at: d.created_at,
    last_seen_at: d.last_seen_at ?? null,
    revoked_at: d.revoked_at ?? null,
  };
}

/**
 * Ends a device's authority here at once (PRINCIPLES.md §10.2): itself, the signing keys it
 * attached, their open streams and their push endpoints. False when there was nothing to revoke.
 */
async function revokeDevice(env: Env, accountId: string, id: string, actor: string, via?: string): Promise<boolean> {
  const { results } = await deviceQueries.revokeReturning(env.DB).bind(Date.now(), accountId, id).all<{ id: string }>();
  for (const r of results) {
    await closeDeviceStreams(env, accountId, r.id, "device revoked");
    await deleteDeviceEndpoints(env, accountId, r.id, "device revoked");
    await audit(env, accountId, actor, "device.revoke", { id: r.id, ...(via ? { via } : {}) });
  }
  return results.length > 0;
}

/** devicebasedauth.org says these credentials are revoked: so is each device whose current one is among them. */
export async function revokeDevicesByCredential(env: Env, credentials: ReadonlyArray<{ status?: { uri?: string; idx?: number } }>): Promise<void> {
  for (const { status } of credentials) {
    if (typeof status?.uri !== "string" || typeof status.idx !== "number") continue;
    const { results } = await deviceQueries.activeByStatus(env.DB).bind(status.uri, status.idx).all<{ id: string; account_id: string }>();
    for (const d of results) await revokeDevice(env, d.account_id, d.id, `device:${d.id}`, "devicebasedauth.org");
  }
}

/** Close active streams when a device loses its local authority. */
export async function closeDeviceStreams(env: Env, accountId: string, deviceId: string, reason: string) {
  const { results } = await topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>();
  for (const r of results) await topicStub(env, r.name).closeDevice(deviceId, 4403, reason);
}

export function registerDeviceRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/v1/devices", async (c) => {
    const id = requireAdmin(await principal(c));
    const { results } = await deviceQueries.listForAccount(c.env.DB).bind(id).all();
    return c.json({ devices: results.map(publicDevice) });
  });

  app.patch("/v1/devices/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const id = c.req.param("id");
    const existing = await deviceQueries.activeOwnedId(c.env.DB).bind(id, accountId).first();
    if (!existing) throw new ApiError("not_found");
    const body = (await c.req.json()) as { name?: unknown; capabilities?: unknown; paused?: unknown; allow_transports?: unknown; deny_transports?: unknown };
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.length > 64) throw new ApiError("bad_request", "name must be a string of up to 64 characters");
      await deviceQueries.updateName(c.env.DB).bind(body.name, id).run();
    }
    if (body.capabilities !== undefined) {
      if (!Array.isArray(body.capabilities) || !body.capabilities.every((x) => typeof x === "string" && x.length <= 32)) {
        throw new ApiError("bad_request", "capabilities must be an array of strings");
      }
      await deviceQueries.updateCapabilities(c.env.DB).bind(JSON.stringify(body.capabilities.slice(0, 16)), id).run();
    }
    if (body.paused !== undefined) {
      if (typeof body.paused !== "boolean") throw new ApiError("bad_request", "paused must be a boolean");
      const { results } = await deviceQueries.setPausedReturning(c.env.DB).bind(body.paused ? 1 : 0, accountId, id).all<{ id: string }>();
      if (body.paused) for (const d of results) await closeDeviceStreams(c.env, accountId, d.id, "device paused");
    }
    if (body.allow_transports !== undefined) {
      const list = validateTransports(body.allow_transports);
      await deviceQueries.updateAllowTransports(c.env.DB).bind(list?.length ? JSON.stringify(list) : null, id).run();
    }
    if (body.deny_transports !== undefined) {
      const list = validateTransports(body.deny_transports);
      await deviceQueries.updateDenyTransports(c.env.DB).bind(list?.length ? JSON.stringify(list) : null, id).run();
    }
    await audit(c.env, accountId, actorOf(p), "device.update", { id, ...body });
    const updated = await deviceQueries.publicById(c.env.DB).bind(id).first();
    return c.json(publicDevice(updated!));
  });

  // A DBA device attaches its Ed25519 signing key (proving it holds it). The device must be free
  // to publish and subscribe on every topic: the key it attaches signs for all of them.
  app.post("/v1/devices/dba", async (c) => {
    const p = await principal(c);
    const accountId = requireAccount(p);
    if (p.kind !== "device" || !p.dba) throw new ApiError("unauthorized", "attach a signing key with a devicebasedauth.org device credential (Authorization: DBA …, DPoP: …)");
    if (!p.dba.allows("publish") || !p.dba.allows("subscribe")) throw new ApiError("forbidden", "attaching a signing key needs grants for subetha:publish and subetha:subscribe on every topic");
    const body = (await c.req.json()) as { device_id?: string; name?: string; capabilities?: string[]; time?: number; proof?: string };
    const id = await checkProof(body);
    const f = deviceFields(body);
    const { uri, idx } = p.dba.status;
    // Re-attaching (a renewed or new credential) is fine; taking over another account's active key is not.
    const r = await deviceQueries.attachDbaSigningKey(c.env.DB)
      .bind(id, accountId, f.name, f.capabilities, Date.now(), p.deviceId, p.dba.credentialId, uri, idx, p.dba.monthlySpendMicros, p.dba.expiresAt).run();
    if (!r.meta.changes) throw new ApiError("conflict", "this signing key is enrolled in another account; revoke it there first");
    await audit(c.env, accountId, actorOf(p), "device.enroll", { id, via: "devicebasedauth.org", dba_device: p.deviceId, credential: p.dba.credentialId });
    return c.json({ id, enrolled: true, dba_device: p.deviceId }, 201);
  });

  // subetha's own enrollment is retired: devices enroll at devicebasedauth.org.
  const retired = (c: Context<Vars>) => c.json({ error: "unsupported", http: 410, message: "subetha's own device enrollment is retired: enroll the device at devicebasedauth.org for audience subetha.us, then attach its signing key with POST /v1/devices/dba", docs: "/docs/devices.html" }, 410);
  app.post("/v1/devices", retired);
  app.post("/v1/device/code", retired);
  app.post("/v1/device/approve", retired);
  app.post("/v1/device/token", retired);

  app.delete("/v1/devices/:id", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    if (!(await revokeDevice(c.env, accountId, c.req.param("id"), actorOf(p)))) throw new ApiError("not_found");
    return c.json({ revoked: true });
  });
}
