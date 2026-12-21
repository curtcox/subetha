// Chat bridges (spec/chat.md §5.2, docs/chat-bridge.md, migration 0031): an AI client that can
// only call remote MCP tools (ChatGPT, say) can't hold a device key, and the relay must never see
// an encrypted room's plaintext. A bridge is a user-run MCP endpoint with a chat device key of its
// own: it encrypts and decrypts, and calls this relay with device-signed requests. The relay
// treats it as one more device of an existing member, bound to the AI client's link:
//
//   1. The linked connection (chat/links.ts) asks: POST /v1/chat/{ws}/bridges (MCP chat_bridge_pair)
//      with the bridge's device id, its endpoint, and the device's signature over both (proof of
//      holding the key, for this member). It gets an approval URL, ten minutes, one answer.
//   2. The member opens it in its own signed-in SubEtha Chat session (/chat-bridge/<code>), sees
//      the device and its verification code (which the bridge shows its operator), the endpoint,
//      the connection, who pays, the encrypted rooms it is in, and that the bridge's operator and
//      the AI client calling it will see those rooms' plaintext; and approves. The device joins the
//      member's chat devices, so member clients seal room keys to it the usual way (§5.1).
//   3. From then on the device's signed requests act as that member, in that workspace, on the
//      chat routes a bridge needs (BRIDGE_ROUTES) and its inbox: billed to the link's sponsor under
//      the connection's caps and grants, checked on every request against the link, the
//      connection's devicebasedauth.org status, and the bridge's own status.
//   4. The member, the sponsor, the connection or the bridge itself revokes it (unlinking does
//      too): the device leaves the key directory and the rooms it held keys for rotate.
import type { Hono } from "hono";
import { chatBridgeProofMessage, chatBridgeVerificationCode, isChatBridgeHosting, type ChatBridgeHosting } from "@subetha/sdk/chat";
import { DEVICE_ID_RE, base64urlDecode, publicKeyFromDeviceId, ulid } from "@subetha/sdk/protocol";
import { accountQueries, audit } from "../accounts.ts";
import { deviceQueries } from "../device-queries.ts";
import { actorOf, isConnector, requireAccount, requireAdmin } from "../auth.ts";
import { grantsAllow } from "../connector.ts";
import { randomBase32, sha256Hex } from "../crypto.ts";
import { attachedCredentialRevoked, type DbaAction } from "../dba.ts";
import { workspaceStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import { DEFAULT_OAUTH_DAILY_CAP_MICROS } from "../oauth.ts";
import type { Env, Principal } from "../types.ts";
import type { LinkRow } from "./link-store.ts";
import { body, wsParam } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

/** How long an approval request stays usable. */
export const BRIDGE_REQUEST_TTL_MS = 10 * 60_000;
/** Open (unexpired, unanswered) requests one link may hold at once. */
export const MAX_OPEN_BRIDGE_REQUESTS = 5;
const CODE_RE = /^[a-z2-7]{32}$/;

export interface BridgeRow {
  id: string; code_hash: string; link_id: string; workspace: string;
  member_account: string; member_handle: string; sponsor_account: string; dba_account: string; credential_id: string;
  client_id: string | null; client_name: string | null; device: string; name: string; endpoint: string | null;
  /** Where the bridge runs, as its v2 proof signed it; null for v1 proofs (migration 0032). */
  hosting: ChatBridgeHosting | null;
  status_uri: string; status_idx: number; grants: string; monthly_cap_micros: number | null;
  status: "pending" | "active" | "revoked" | "denied";
  created_at: number; expires_at: number; approved_at: number | null; revoked_at: number | null; revoked_by: string | null;
}

export const bridgeState = (r: BridgeRow, now = Date.now()) => (r.status === "pending" && r.expires_at <= now ? "expired" : r.status);
export const bridgeApprovalUrl = (env: Env, code: string) => `${env.BASE_URL}/chat-bridge/${code}`;

/** Where a bridge runs, in words, for the approval page and the bridge's views. */
export function hostingText(h: ChatBridgeHosting | null | undefined): string {
  switch (h) {
    case "local": return "On its operator's own device, as a local (stdio) MCP server the AI client launches. It has no public endpoint.";
    case "node": return "On a machine its operator controls, as a Node server (the operator says so; the relay can't check).";
    case "cloudflare": return "In its operator's own Cloudflare account, as a Worker (the operator says so; the relay can't check).";
    case "other": return "Somewhere its operator chose (not one of the hosting options SubEtha documents).";
    default: return "Not stated (a bridge made before bridges signed where they run).";
  }
}

/** The plaintext notice the member reads before approving, and the connection sees when it asks. */
export function plaintextNotice(r: Pick<BridgeRow, "member_handle" | "workspace" | "endpoint" | "client_name"> & { hosting?: ChatBridgeHosting | null }): string {
  const client = `the AI client that calls it${r.client_name ? ` (${r.client_name})` : ""}`;
  const where = r.endpoint ? `the bridge at ${r.endpoint}` : "the bridge";
  // Who, besides the AI client, holds the plaintext: it depends on where the bridge runs.
  const who = r.hosting === "local"
    ? `the device it runs on (its operator's own) and ${client}, which means that client's provider too, see the room's messages in plain text`
    : r.hosting === "cloudflare"
      ? `whoever owns the Cloudflare account it runs in, Cloudflare itself, and ${client} see the room's messages in plain text. Cloudflare also hosts this relay, so it handles both the ciphertext and the plaintext; SubEtha's operators still can't read the room`
      : `whoever runs it${r.hosting === "node" ? " (on a machine they control)" : ""}, and ${client}, see the room's messages in plain text`;
  return `Approving makes ${where} one of @${r.member_handle}'s devices in @${r.workspace}. Once a member's client shares a room key with it, ${where} decrypts that encrypted room: ${who}, and the bridge posts encrypted messages as @${r.member_handle}. The relay still sees only ciphertext. Revoke it at any time; the rooms it held keys for then get new keys.`;
}

async function view(r: BridgeRow, extra: Record<string, unknown> = {}) {
  return {
    id: r.id, workspace: r.workspace, status: bridgeState(r), member: r.member_handle,
    device: r.device, verification_code: await chatBridgeVerificationCode(r.device), name: r.name, endpoint: r.endpoint, hosting: r.hosting ?? null,
    link: r.link_id, client: { name: r.client_name, client_id: r.client_id, connection: r.credential_id },
    created_at: Math.floor(r.created_at / 1000), expires_at: Math.floor(r.expires_at / 1000),
    approved_at: r.approved_at ? Math.floor(r.approved_at / 1000) : null, revoked_at: r.revoked_at ? Math.floor(r.revoked_at / 1000) : null,
    ...extra,
  };
}

/** The member's own signed-in session: a person's admin credential, never a connector or a bridge. */
function requireApprover(p: Principal): string {
  if (isConnector(p)) throw new ApiError("forbidden", "an AI client or a bridge can't approve a bridge: the member approves from its own signed-in SubEtha Chat session");
  return requireAdmin(p);
}

async function byCode(env: Env, code: string): Promise<BridgeRow> {
  if (!CODE_RE.test(code)) throw new ApiError("not_found", "no such bridge request");
  const r = await env.DB.prepare("SELECT * FROM chat_bridges WHERE code_hash = ?").bind(await sha256Hex(code)).first<BridgeRow>();
  if (!r) throw new ApiError("not_found", "no such bridge request");
  return r;
}

const expired = () => new ApiError("conflict", "this bridge request has expired: ask the AI client for a new one (chat_bridge_pair)", { code: "bridge_request_expired" });
const used = () => new ApiError("conflict", "this bridge request was already answered", { code: "bridge_request_used" });

/** The active link of this connection in `workspace` (chat/links.ts), or a 403 saying to link first. */
async function activeLink(env: Env, p: Principal, workspace: string): Promise<LinkRow> {
  if (!isConnector(p) || p.dba.bridge) throw new ApiError("forbidden", "only an AI client connected with OAuth (devicebasedauth.org) and linked to a member pairs a bridge", { code: "bridge_needs_link" });
  if (!p.dba.chatLinks?.[workspace]) throw new ApiError("forbidden", `this connection isn't linked to a member of @${workspace}: link first (chat_link), then pair the bridge`, { code: "bridge_needs_link" });
  const link = await env.DB.prepare("SELECT * FROM chat_links WHERE workspace = ? AND credential_id = ? AND sponsor_account = ? AND dba_account = ? AND status = 'active'")
    .bind(workspace, p.dba.credentialId, p.accountId, p.dba.dbaAccount).first<LinkRow>();
  if (!link?.member_account || !link.member_handle) throw new ApiError("forbidden", `this connection isn't linked to a member of @${workspace}`, { code: "bridge_needs_link" });
  return link;
}

async function verifyProof(workspace: string, handle: string, device: string, endpoint: string | null, hosting: ChatBridgeHosting | null, proof: unknown): Promise<void> {
  if (typeof proof !== "string" || !/^[A-Za-z0-9_-]{80,100}$/.test(proof)) throw new ApiError("bad_request", "proof must be the bridge device's base64url signature of its pairing (spec/chat.md §5.2)");
  let ok = false;
  try {
    const key = await crypto.subtle.importKey("raw", publicKeyFromDeviceId(device).slice().buffer as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "Ed25519" }, key, base64urlDecode(proof).slice().buffer as ArrayBuffer, chatBridgeProofMessage(workspace, handle, device, endpoint, hosting).slice().buffer as ArrayBuffer);
  } catch { ok = false; }
  if (!ok) throw new ApiError("bad_signature", "proof isn't this device's signature of a pairing with this member, endpoint and hosting");
}

/** The signed hosting (v2 proof), or null for a v1 proof; and the endpoint it requires or forbids. */
function hostingOf(v: unknown, endpoint: string | null): ChatBridgeHosting | null {
  if (v === undefined || v === null || v === "") return null;
  if (!isChatBridgeHosting(v)) throw new ApiError("bad_request", "hosting must be local, node, cloudflare or other, exactly as the bridge printed it (it is signed)");
  if (v === "local" && endpoint) throw new ApiError("bad_request", "a local (stdio) bridge has no endpoint: leave endpoint out");
  if ((v === "node" || v === "cloudflare") && !endpoint) throw new ApiError("bad_request", `a ${v} bridge serves MCP at an endpoint: give it (https://…/mcp)`);
  return v;
}

function endpointOf(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || v.length > 512) throw new ApiError("bad_request", "endpoint must be the bridge's MCP URL (https://…/mcp), at most 512 characters");
  let u: URL;
  try { u = new URL(v); } catch { throw new ApiError("bad_request", "endpoint must be a URL"); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname))) throw new ApiError("bad_request", "endpoint must be https (or http on localhost)");
  if (u.username || u.password || u.hash) throw new ApiError("bad_request", "endpoint must not carry credentials or a fragment");
  return u.toString();
}

/**
 * Revokes a bridge: its row, then its device in the workspace's key directory (rooms it held keys
 * for rotate). Safe to call twice.
 */
export async function revokeBridge(env: Env, r: BridgeRow, by: string): Promise<void> {
  const now = Date.now();
  const res = await env.DB.prepare("UPDATE chat_bridges SET status = CASE status WHEN 'pending' THEN 'denied' ELSE 'revoked' END, revoked_at = ?, revoked_by = ? WHERE id = ? AND status IN ('active', 'pending')").bind(now, by, r.id).run();
  if (r.status === "active") {
    const { rotated } = await workspaceStub(env, r.workspace).removeBridgeDevice(r.member_account, r.device);
    if (res.meta.changes) {
      const detail = { workspace: r.workspace, bridge: r.id, device: r.device, member: r.member_handle, rotated: rotated.length };
      await audit(env, r.sponsor_account, by, "chat.bridge.revoke", detail);
      await audit(env, r.member_account, by, "chat.bridge.revoke", detail);
    }
  }
}

/** Revokes every bridge of a link (the link is going: chat/links.ts). */
export async function revokeLinkBridges(env: Env, linkId: string, by: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM chat_bridges WHERE link_id = ? AND status IN ('active', 'pending')").bind(linkId).all<BridgeRow>();
  for (const r of results) await revokeBridge(env, r, by);
}

// ---------- what a bridge's signed requests may do ----------
const ROOM = "(?:channels/[a-z0-9][a-z0-9_-]{0,79}|dms/[a-z2-7]{26})";
const MSG = "[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}";
/** [method, path under /v1/chat/{ws}]: reading, posting, replying, reacting and room keys; never directory changes. */
const BRIDGE_ROUTES: readonly (readonly [string, RegExp])[] = [
  ["GET", /^$/], ["GET", /^\/(channels|dms|members)$/], ["GET", /^\/me\/(unreads|devices)$/],
  ["GET", /^\/bridge$/], ["DELETE", /^\/bridge$/],
  ["GET", new RegExp(`^/${ROOM}$`)],
  ["GET", new RegExp(`^/${ROOM}/keys$`)], ["PUT", new RegExp(`^/${ROOM}/keys$`)],
  ["GET", new RegExp(`^/${ROOM}/messages$`)], ["POST", new RegExp(`^/${ROOM}/messages$`)],
  ["GET", new RegExp(`^/${ROOM}/messages/${MSG}$`)], ["PATCH", new RegExp(`^/${ROOM}/messages/${MSG}$`)],
  ["PUT", new RegExp(`^/${ROOM}/messages/${MSG}/reactions/[^/]{1,64}$`)], ["DELETE", new RegExp(`^/${ROOM}/messages/${MSG}/reactions/[^/]{1,64}$`)],
  ["PUT", new RegExp(`^/${ROOM}/read$`)],
];

/** Whether a bridge of `member` in `ws` may make this request: its workspace's chat routes above, and its own inbox (to find messages for it). */
export function bridgeMayRequest(method: string, path: string, ws: string, memberHandle: string): boolean {
  const base = `/v1/chat/${ws}`;
  if (path === base || path.startsWith(`${base}/`)) {
    const rest = path.slice(base.length);
    return BRIDGE_ROUTES.some(([m, re]) => m === method && re.test(rest));
  }
  // The member's inbox topic (@ws/m-<handle>_inbox), polled as JSON.
  let p = path;
  try { p = decodeURIComponent(path); } catch { return false; }
  return method === "GET" && p === `/@${ws}/m-${memberHandle}_inbox/json`;
}

/**
 * The principal for a signed request from a chat bridge's device (devices.ts, once the signature
 * checks out and the key isn't an account device), or null when the key isn't an active bridge.
 * It is shaped like the linked connection's own principal (connector.ts): it acts as the linked
 * member in its workspace and is billed to the sponsor under the same per-connection caps, but it
 * reaches only BRIDGE_ROUTES and its grants are the ones the connection held when it paired.
 */
export async function authenticateBridge(req: Request, env: Env, device: string): Promise<Principal | null> {
  const r = await env.DB.prepare("SELECT b.*, l.status AS link_status FROM chat_bridges b JOIN chat_links l ON l.id = b.link_id WHERE b.device = ? AND b.status = 'active'")
    .bind(device).first<BridgeRow & { link_status: string }>();
  if (!r) return null;
  if (r.link_status !== "active") {
    await revokeBridge(env, r, "chat.link.revoke").catch(() => {});
    throw new ApiError("unauthorized", "this bridge's link was removed: link again (chat_link) and pair a new bridge", { reason: "bridge_link_removed" });
  }
  let revoked: boolean;
  try { revoked = await attachedCredentialRevoked(env, r.status_uri, r.status_idx); } catch { throw new ApiError("provider_unavailable", "devicebasedauth.org status list is unavailable; try again shortly"); }
  if (revoked) {
    await revokeBridge(env, r, "devicebasedauth.org").catch(() => {});
    throw new ApiError("unauthorized", "the AI client connection this bridge was paired through was revoked at devicebasedauth.org", { reason: "bridge_connection_revoked" });
  }
  const url = new URL(req.url);
  if (!bridgeMayRequest(req.method, url.pathname, r.workspace, r.member_handle)) {
    throw new ApiError("forbidden", `a chat bridge reads and posts in @${r.workspace} only (its rooms, keys, messages and inbox)`, { code: "bridge_chat_only" });
  }
  const acct = await accountQueries.oauthDailyCap(env.DB).bind(r.sponsor_account).first<{ oauth_daily_cap_micros: number | null }>();
  const daily = acct?.oauth_daily_cap_micros ?? DEFAULT_OAUTH_DAILY_CAP_MICROS;
  if (daily <= 0) throw new ApiError("forbidden", "OAuth access (AI clients) is turned off for this account", { code: "oauth_disabled" });
  let grants: unknown = [];
  try { grants = JSON.parse(r.grants); } catch { /* none: nothing allowed */ }
  const allows = (action: DbaAction, topic?: string) => grantsAllow(env, grants, req, action, topic);
  return {
    kind: "device", accountId: r.sponsor_account, deviceId: r.device, transports: null, denyTransports: null,
    dba: {
      service: "connector", dbaAccount: r.dba_account, credentialId: r.credential_id, status: { uri: r.status_uri, idx: r.status_idx },
      monthlySpendMicros: r.monthly_cap_micros, expiresAt: Number.MAX_SAFE_INTEGER, dailySpendMicros: daily,
      clientName: `${r.client_name ?? "AI client"} (bridge ${r.name})`.slice(0, 64), ...(r.client_id ? { clientId: r.client_id } : {}),
      chatLinks: { [r.workspace]: r.member_account }, grants, bridge: { id: r.id, workspace: r.workspace },
      allows, canRequestOnline: allows, onlineResource: (_a, t) => t, holdsAny: (actions) => actions.some((a) => allows(a)),
    },
  };
}

export function registerChatBridgeRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  // ---------- 1. the linked connection asks ----------
  app.post("/v1/chat/:ws/bridges", async (c) => {
    const p = await principal(c);
    const workspace = wsParam(c);
    const link = await activeLink(c.env, p, workspace);
    if (!isConnector(p)) throw new ApiError("forbidden");
    const b = await body(c);
    const device = String(b.device ?? "");
    if (!DEVICE_ID_RE.test(device)) throw new ApiError("bad_request", "device must be the bridge's device id (dev_ + 52 base32 characters)");
    try { publicKeyFromDeviceId(device); } catch { throw new ApiError("bad_request", "non-canonical device id"); }
    const endpoint = endpointOf(b.endpoint);
    const hosting = hostingOf(b.hosting, endpoint);
    await verifyProof(workspace, link.member_handle!, device, endpoint, hosting, b.proof);
    const name = b.name === undefined || b.name === null ? "bridge" : String(b.name).replace(/[\u0000-\u001f]/g, "").trim().slice(0, 64) || "bridge";
    const now = Date.now();
    if (await deviceQueries.activeExistsById(c.env.DB).bind(device).first()) {
      throw new ApiError("conflict", "this key is enrolled as an account device: give the bridge a key of its own", { code: "bridge_already_paired" });
    }
    const taken = await c.env.DB.prepare("SELECT link_id FROM chat_bridges WHERE device = ? AND status = 'active'").bind(device).first<{ link_id: string }>();
    if (taken) throw new ApiError("conflict", taken.link_id === link.id ? "this bridge is already paired: check it with chat_bridge_status" : "this device already acts for another bridge: give each bridge its own key", { code: "bridge_already_paired" });
    const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM chat_bridges WHERE link_id = ? AND status = 'pending' AND expires_at > ?").bind(link.id, now).first<{ n: number }>();
    if ((open?.n ?? 0) >= MAX_OPEN_BRIDGE_REQUESTS) throw new ApiError("rate_limited", `this link has ${MAX_OPEN_BRIDGE_REQUESTS} open bridge requests: wait for one to be answered or to expire`);
    await meterApiRequest(c.env, p.accountId, p, "chat", "chat_setup");
    const code = randomBase32(20);
    const row: BridgeRow = {
      id: `brg_${ulid()}`, code_hash: await sha256Hex(code), link_id: link.id, workspace, member_account: link.member_account!, member_handle: link.member_handle!,
      sponsor_account: p.accountId, dba_account: p.dba.dbaAccount, credential_id: p.dba.credentialId, client_id: p.dba.clientId ?? null, client_name: p.dba.clientName ?? null,
      device, name, endpoint, hosting, status_uri: p.dba.status.uri, status_idx: p.dba.status.idx, grants: JSON.stringify(p.dba.grants ?? []), monthly_cap_micros: p.dba.monthlySpendMicros,
      status: "pending", created_at: now, expires_at: now + BRIDGE_REQUEST_TTL_MS, approved_at: null, revoked_at: null, revoked_by: null,
    };
    await c.env.DB.prepare("INSERT INTO chat_bridges (id, code_hash, link_id, workspace, member_account, member_handle, sponsor_account, dba_account, credential_id, client_id, client_name, device, name, endpoint, hosting, status_uri, status_idx, grants, monthly_cap_micros, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
      .bind(row.id, row.code_hash, row.link_id, workspace, row.member_account, row.member_handle, row.sponsor_account, row.dba_account, row.credential_id, row.client_id, row.client_name, device, name, endpoint, hosting, row.status_uri, row.status_idx, row.grants, row.monthly_cap_micros, now, row.expires_at).run();
    await audit(c.env, p.accountId, actorOf(p), "chat.bridge.request", { workspace, bridge: row.id, device, link: link.id, hosting });
    return c.json(await view(row, {
      approval_url: bridgeApprovalUrl(c.env, code), plaintext: plaintextNotice(row),
      note: `Ask @${row.member_handle} to open approval_url signed in to SubEtha Chat as itself, check that the verification code matches the one the bridge shows, and approve, within ${BRIDGE_REQUEST_TTL_MS / 60_000} minutes. Until then the bridge can't act.`,
    }), 201);
  });

  // ---------- 2. the member looks, then approves or denies ----------
  const review = async (c: C, approver: string, r: BridgeRow) => {
    const ws = workspaceStub(c.env, r.workspace);
    const info = unwrap(await ws.get(approver));
    const you = info.you;
    const [channels, dms] = await Promise.all([ws.listChannels(approver), ws.listDms(approver)]);
    const rooms = [
      ...(channels.ok ? channels.value.filter((x) => x.encrypted && x.member).map((x) => `#${x.name}`) : []),
      ...(dms.ok ? dms.value.filter((x) => x.encrypted).map((x) => `DM with ${x.members.map((h) => `@${h}`).join(", ")}`) : []),
    ];
    const sponsor = await accountQueries.handleAndOAuthDailyCap(c.env.DB).bind(r.sponsor_account).first<{ handle: string | null; oauth_daily_cap_micros: number | null }>();
    const daily = sponsor?.oauth_daily_cap_micros ?? DEFAULT_OAUTH_DAILY_CAP_MICROS;
    const who = sponsor?.handle ? `@${sponsor.handle}` : "the sponsor";
    return {
      ...(await view(r)),
      workspace_name: info.name,
      member: { handle: you.handle, name: you.name, role: you.role, kind: you.kind },
      requesting_client: { name: r.client_name, client_id: r.client_id, connection: r.credential_id, dba_account: r.dba_account, link: r.link_id },
      sponsor: { handle: sponsor?.handle ?? null },
      billing: { payer: sponsor?.handle ?? null, daily_cap_usd_micros: daily, terms: `What the bridge does as you is charged to ${who}'s account (the account that connected the AI client), within the same AI-client cap of $${(daily / 1e6).toFixed(2)} a day and the connection's devicebasedauth.org limits as the client itself. Your balance isn't charged and no cap changes.` },
      encrypted_rooms: rooms,
      hosting_text: hostingText(r.hosting),
      plaintext: plaintextNotice(r),
      access: "The bridge reads and posts as you in this workspace only, in the channels and DMs you are in: messages, threads, reactions and room keys. It can't change members, channels, invites or links, and it adds you to nothing.",
      ...(r.member_account !== approver ? { mismatch: `This request is for @${r.member_handle}, but you are @${you.handle} here: approve only from @${r.member_handle}'s session.` } : {}),
    };
  };

  app.get("/v1/chat/bridge-requests/:code", async (c) => {
    const approver = requireApprover(await principal(c));
    const r = await byCode(c.env, c.req.param("code"));
    return c.json(await review(c, approver, r), 200, { "cache-control": "no-store" });
  });

  app.post("/v1/chat/bridge-requests/:code/approve", async (c) => {
    const p = await principal(c);
    const approver = requireApprover(p);
    const b = await body(c);
    if (b.confirm !== true || b.plaintext !== true) throw new ApiError("bad_request", "approve explicitly, acknowledging that the bridge and its AI client will see plaintext: {\"confirm\": true, \"plaintext\": true}");
    const r = await byCode(c.env, c.req.param("code"));
    if (r.status === "active" && r.member_account === approver) return c.json(await view(r, { already: true }));
    const state = bridgeState(r);
    if (state === "expired") throw expired();
    if (state !== "pending") throw used();
    if (r.member_account !== approver) throw new ApiError("forbidden", `this request is for @${r.member_handle}: approve from @${r.member_handle}'s own session`, { code: "bridge_member_mismatch" });
    // The member types the code the bridge shows its operator: approving the device that is
    // actually running, not one a message in a room talked the AI client into naming.
    if (String(b.verification_code ?? "").toUpperCase().replace(/[^A-Z2-7]/g, "") !== (await chatBridgeVerificationCode(r.device)).replace("-", "")) {
      throw new ApiError("bad_request", "verification_code must match the code the bridge shows its operator (subetha chat bridge status): if it doesn't, deny this request", { code: "bridge_code_mismatch" });
    }
    const link = await c.env.DB.prepare("SELECT status, member_account FROM chat_links WHERE id = ?").bind(r.link_id).first<{ status: string; member_account: string | null }>();
    if (link?.status !== "active" || link.member_account !== approver) throw new ApiError("conflict", "the AI client's link to you was removed: link again (chat_link) and ask for a new bridge request", { code: "bridge_link_removed" });
    const now = Date.now();
    let changes = 0;
    try {
      const res = await c.env.DB.prepare("UPDATE chat_bridges SET status = 'active', approved_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?").bind(now, r.id, now).run();
      changes = res.meta.changes ?? 0;
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) throw new ApiError("conflict", "this device already acts for another bridge", { code: "bridge_already_paired" });
      throw e;
    }
    if (!changes) {
      const again = await byCode(c.env, c.req.param("code"));
      if (again.status === "active" && again.member_account === approver) return c.json(await view(again, { already: true }));
      throw bridgeState(again) === "expired" ? expired() : used();
    }
    const added = await workspaceStub(c.env, r.workspace).addBridgeDevice(approver, r.device, `bridge: ${r.name}`);
    if (!added.ok) {
      // The directory refused (ten devices already, or the member left): undo, and say why.
      await c.env.DB.prepare("UPDATE chat_bridges SET status = 'denied', revoked_at = ?, revoked_by = ? WHERE id = ?").bind(Date.now(), "relay", r.id).run();
      unwrap(added);
    }
    const detail = { workspace: r.workspace, bridge: r.id, device: r.device, member: r.member_handle, link: r.link_id, endpoint: r.endpoint, hosting: r.hosting ?? null };
    await audit(c.env, approver, actorOf(p), "chat.bridge.approve", detail);
    await audit(c.env, r.sponsor_account, actorOf(p), "chat.bridge.approve", detail);
    return c.json(await view({ ...r, status: "active", approved_at: now }, { next: "A member client that holds each encrypted room's key (an open SubEtha Chat tab or the CLI) shares it with the bridge's device the next time it opens the room. chat_bridge_status shows when it has." }));
  });

  app.post("/v1/chat/bridge-requests/:code/deny", async (c) => {
    const p = await principal(c);
    const approver = requireApprover(p);
    const r = await byCode(c.env, c.req.param("code"));
    if (r.member_account !== approver && r.sponsor_account !== approver) throw new ApiError("not_found", "no such bridge request");
    const state = bridgeState(r);
    if (state === "denied") return c.json(await view(r));
    if (state === "expired") throw expired();
    if (state !== "pending") throw used();
    await c.env.DB.prepare("UPDATE chat_bridges SET status = 'denied', revoked_at = ?, revoked_by = ? WHERE id = ? AND status = 'pending'").bind(Date.now(), actorOf(p), r.id).run();
    await audit(c.env, r.sponsor_account, actorOf(p), "chat.bridge.deny", { workspace: r.workspace, bridge: r.id });
    return c.json(await view({ ...r, status: "denied" }));
  });

  // ---------- 3. who sees which bridges ----------
  app.get("/v1/chat/bridges", async (c) => {
    const p = await principal(c);
    if (isConnector(p)) {
      if (p.dba.bridge) throw new ApiError("forbidden", "a bridge reads its own status at /v1/chat/{ws}/bridge", { code: "bridge_chat_only" });
      const { results } = await c.env.DB.prepare("SELECT * FROM chat_bridges WHERE credential_id = ? AND sponsor_account = ? AND dba_account = ? ORDER BY created_at DESC LIMIT 50")
        .bind(p.dba.credentialId, p.accountId, p.dba.dbaAccount).all<BridgeRow>();
      return c.json({ bridges: await Promise.all(results.map((r) => view(r))) });
    }
    const me = requireAccount(p);
    const { results } = await c.env.DB.prepare("SELECT * FROM chat_bridges WHERE (member_account = ? OR sponsor_account = ?) AND status IN ('active', 'pending', 'revoked') ORDER BY created_at DESC LIMIT 100").bind(me, me).all<BridgeRow>();
    return c.json({ bridges: await Promise.all(results.map((r) => view(r, { you: r.member_account === me ? "member" : "sponsor" }))) });
  });

  // The bridge itself: its own record (is it approved, for whom), and revoking itself.
  app.get("/v1/chat/:ws/bridge", async (c) => {
    const p = await principal(c);
    if (!isConnector(p) || !p.dba.bridge || p.dba.bridge.workspace !== wsParam(c)) throw new ApiError("forbidden", "only a chat bridge reads its own record here; others use /v1/chat/bridges");
    const r = await c.env.DB.prepare("SELECT * FROM chat_bridges WHERE id = ?").bind(p.dba.bridge.id).first<BridgeRow>();
    await meterApiRequest(c.env, p.accountId, p, "chat");
    return c.json(await view(r!, { plaintext: plaintextNotice(r!) }));
  });
  app.delete("/v1/chat/:ws/bridge", async (c) => {
    const p = await principal(c);
    if (!isConnector(p) || !p.dba.bridge || p.dba.bridge.workspace !== wsParam(c)) throw new ApiError("forbidden", "only a chat bridge revokes itself here; others use DELETE /v1/chat/bridges/{id}");
    const r = await c.env.DB.prepare("SELECT * FROM chat_bridges WHERE id = ?").bind(p.dba.bridge.id).first<BridgeRow>();
    await revokeBridge(c.env, r!, actorOf(p));
    return c.json(await view({ ...r!, status: "revoked", revoked_at: Date.now() }));
  });

  // ---------- 4. revoking ----------
  app.delete("/v1/chat/bridges/:id", async (c) => {
    const p = await principal(c);
    const r = await c.env.DB.prepare("SELECT * FROM chat_bridges WHERE id = ?").bind(c.req.param("id")).first<BridgeRow>();
    if (isConnector(p)) {
      if (p.dba.bridge) throw new ApiError("forbidden", "a bridge revokes itself with DELETE /v1/chat/{ws}/bridge", { code: "bridge_chat_only" });
      if (!r || r.credential_id !== p.dba.credentialId || r.sponsor_account !== p.accountId) throw new ApiError("not_found", "no such bridge");
    } else {
      const me = requireApprover(p);
      if (!r || (r.member_account !== me && r.sponsor_account !== me)) throw new ApiError("not_found", "no such bridge");
    }
    if (r.status === "revoked" || r.status === "denied") return c.json(await view(r));
    await revokeBridge(c.env, r, actorOf(p));
    return c.json(await view({ ...r, status: r.status === "pending" ? "denied" : "revoked", revoked_at: Date.now() }));
  });

  // ---------- the page the member opens ----------
  const page = (code: string | null) => {
    if (code !== null && !CODE_RE.test(code)) throw new ApiError("not_found", "no such bridge request");
    return new Response(bridgePage(code), {
      headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex",
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "x-frame-options": "DENY",
      },
    });
  };
  app.get("/chat-bridge", () => page(null));
  app.get("/chat-bridge/", () => page(null));
  app.get("/chat-bridge/:code", (c) => page(c.req.param("code")));
}

/**
 * The approval page: it uses this browser's SubEtha Chat session (the token the chat app keeps),
 * shows the request with its plaintext notice, and asks the member to type the verification code
 * the bridge shows and to confirm twice. With no code, it lists bridges and revokes them.
 */
function bridgePage(code: string | null): string {
  const data = JSON.stringify({ code }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${code ? "Approve a chat bridge" : "Chat bridges"} · SubEtha Chat</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/style.css">
<style>main{max-width:42rem;margin:2rem auto;padding:0 1rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.4rem 1rem}dt{font-weight:600}.warn{border-left:4px solid #c60;padding:.5rem 1rem;background:#c601}code{font-size:1.2em}button{margin:.5rem .5rem 0 0}</style></head>
<body><main><h1>${code ? "Approve a chat bridge as one of your devices" : "Chat bridges acting for your members"}</h1><div id="out">Loading…</div></main>
<script>
(() => {
  const { code } = ${data};
  const out = document.getElementById("out");
  const token = (() => { try { return localStorage.getItem("subetha.token"); } catch { return null; } })();
  const el = (tag, props = {}, ...kids) => { const e = document.createElement(tag); Object.assign(e, props); for (const k of kids) e.append(k); return e; };
  const api = async (method, path, body) => {
    const r = await fetch(path, { method, headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.message || ("HTTP " + r.status));
    return j;
  };
  const show = (...kids) => { out.replaceChildren(...kids); };
  if (!token) {
    show(el("p", { textContent: "Sign in to SubEtha Chat in this browser as the member the bridge will act for, then reload this page." }), el("p", {}, el("a", { href: "/chat/", textContent: "Open SubEtha Chat" })));
    return;
  }
  const list = async () => {
    const { bridges } = await api("GET", "/v1/chat/bridges");
    const live = bridges.filter((b) => b.status === "active");
    if (!live.length) { show(el("p", { textContent: "No chat bridge acts for your members." })); return; }
    show(el("ul", {}, ...live.map((b) => el("li", {},
      "@" + b.workspace + ": " + b.name + " (" + (b.endpoint || (b.hosting === "local" ? "local, on its operator's device" : "no endpoint given")) + ", code " + b.verification_code + ") acts as @" + b.member + " for " + (b.client.name || "an AI client") + " ",
      el("button", { textContent: "Revoke", onclick: async () => { await api("DELETE", "/v1/chat/bridges/" + encodeURIComponent(b.id)); await list(); } })))));
  };
  const review = async () => {
    const r = await api("GET", "/v1/chat/bridge-requests/" + code);
    const row = (k, v) => [el("dt", { textContent: k }), el("dd", { textContent: v })];
    const details = el("dl", {},
      ...row("Workspace", "@" + r.workspace + (r.workspace_name ? " (" + r.workspace_name + ")" : "")),
      ...row("Member (you)", "@" + r.member.handle + (r.member.name ? " · " + r.member.name : "") + " · " + r.member.role + " · " + r.member.kind),
      ...row("Bridge", r.name + " · device " + r.device),
      ...row("Runs", r.hosting_text),
      ...row("Endpoint", r.endpoint || (r.hosting === "local" ? "none: local (stdio)" : "(not given)")),
      ...row("Requested by", (r.requesting_client.name || "an AI client") + (r.requesting_client.client_id ? " · " + r.requesting_client.client_id : "") + " · connection " + r.requesting_client.connection),
      ...row("Sponsor", r.sponsor.handle ? "@" + r.sponsor.handle : "unknown"),
      ...row("Billing", r.billing.terms),
      ...row("Access", r.access),
      ...row("Encrypted rooms you're in", r.encrypted_rooms.length ? r.encrypted_rooms.join(", ") : "none yet"),
      ...row("Status", r.status + (r.status === "pending" ? " until " + new Date(r.expires_at * 1000).toLocaleTimeString() : "")));
    const kids = [details, el("p", { className: "warn", textContent: r.plaintext })];
    if (r.mismatch) kids.push(el("p", { className: "warn", textContent: r.mismatch }));
    if (r.status === "pending" && !r.mismatch) {
      const vc = el("input", { id: "vc", autocomplete: "off", placeholder: "ABCD-EFGH", size: 10 });
      const ok = el("input", { type: "checkbox", id: "ok" });
      const pt = el("input", { type: "checkbox", id: "pt" });
      const approve = el("button", { textContent: "Approve bridge", disabled: true, onclick: async () => {
        try { await api("POST", "/v1/chat/bridge-requests/" + code + "/approve", { confirm: true, plaintext: true, verification_code: vc.value }); show(el("p", { textContent: "Approved. The bridge is one of @" + r.member.handle + "'s devices in @" + r.workspace + ". Open each encrypted room in SubEtha Chat once so your browser shares its key with the bridge. Revoke any time:" }), el("p", {}, el("a", { href: "/chat-bridge/", textContent: "Chat bridges" }))); }
        catch (e) { kids.push(el("p", { className: "warn", textContent: e.message })); show(...kids); }
      } });
      const check = () => { approve.disabled = !(ok.checked && pt.checked && vc.value.replace(/[^A-Za-z2-7]/g, "").length === 8); };
      ok.onchange = check; pt.onchange = check; vc.oninput = check;
      kids.push(el("p", {}, el("label", { htmlFor: "vc", textContent: "Verification code the bridge shows (its operator reads it from the bridge): " }), vc),
        el("p", {}, ok, el("label", { htmlFor: "ok", textContent: " I am @" + r.member.handle + " and I want this bridge to read and post as me in @" + r.workspace + "." })),
        el("p", {}, pt, el("label", { htmlFor: "pt", textContent: r.hosting === "local" ? " I understand the device this bridge runs on and the AI client that runs it (and that client's provider) will see the plaintext of my encrypted rooms here." : r.hosting === "cloudflare" ? " I understand the owner of the Cloudflare account this bridge runs in, Cloudflare, and the AI client that calls it will see the plaintext of my encrypted rooms here." : " I understand the bridge's operator and the AI client that calls it will see the plaintext of my encrypted rooms here." })),
        approve, el("button", { textContent: "Deny", onclick: async () => { await api("POST", "/v1/chat/bridge-requests/" + code + "/deny"); show(el("p", { textContent: "Denied. Nothing was paired." })); } }));
    }
    show(...kids);
  };
  (code ? review() : list()).catch((e) => show(el("p", { className: "warn", textContent: e.message })));
})();
</script></body></html>`;
}
