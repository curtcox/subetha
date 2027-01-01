// The chat bridge's OAuth authorization server (RFC 8414, 7591, PKCE S256 and rotating refresh tokens; see bridge.ts).
import { base64urlEncode, timingSafeEqual, utf8 } from "../protocol/encoding.ts";
import { fetchCimd, isCimdClientId } from "./bridge-cimd.ts";
import {
  type ChatBridgeState, ACCESS_TTL_S, REFRESH_TTL_S, REFRESH_GRACE_S, CIMD_TTL_S, CODE_TTL_MS,
  MAX_CLIENTS, sha256Hex, formOf, randomToken, normCode,
} from "./bridge-state.ts";
import { json, redirect, page } from "./bridge-http.ts";
import { escapeHtml } from "../protocol/escape.ts";
import type { ChatBridge } from "./bridge.ts";

class TooMany extends Error {}
class InvalidGrant extends Error {}

export function asMetadata(br: ChatBridge) {
  const o = br.origin;
  return {
    issuer: o, authorization_endpoint: `${o}/authorize`, token_endpoint: `${o}/token`, registration_endpoint: `${o}/register`,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["chat"],
    client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
  };
}

/**
 * Makes a client known by its metadata document (bridge-cimd.ts) before an authorization request
 * is checked: fetched on first sight and again once a day (a failed refetch keeps what was known).
 * Returns an error page when the document can't be used; null otherwise (registered clients too).
 */
async function knowClient(br: ChatBridge, client_id: string): Promise<Response | null> {
  if (!isCimdClientId(client_id)) return null;
  const known = br.state.clients[client_id];
  const now = Math.floor(br.now() / 1000);
  if (known?.cimd && now - known.cimd < CIMD_TTL_S) return null;
  let doc: { name: string; redirect_uris: string[] };
  try {
    doc = await fetchCimd(client_id, { fetch: br.fetchImpl, hosts: br.redirectHosts, redirectOk: (u) => redirectOk(br, u) });
  } catch (e) {
    return known ? null : page("Can't connect", `<p>${escapeHtml((e as Error).message)}.</p>`, 400);
  }
  try {
    await br.mutate((s) => {
      if (!s.clients[client_id] && Object.keys(s.clients).length >= MAX_CLIENTS) throw new TooMany();
      s.clients[client_id] = { ...doc, created_at: s.clients[client_id]?.created_at ?? now, cimd: now };
    });
  } catch (e) {
    if (e instanceof TooMany) return page("Can't connect", "<p>Too many connected clients: the bridge's operator can run <code>subetha chat bridge reset-clients</code>.</p>", 400);
    throw e;
  }
  return null;
}

function redirectOk(br: ChatBridge, u: string): boolean {
  try {
    const r = new URL(u);
    if (r.hash) return false;
    if (r.protocol === "https:") return br.redirectHosts.has(r.hostname);
    return r.protocol === "http:" && (r.hostname === "localhost" || r.hostname === "127.0.0.1") && br.redirectHosts.has(r.hostname);
  } catch { return false; }
}

export async function register(br: ChatBridge, req: Request): Promise<Response> {
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const uris = Array.isArray(b?.redirect_uris) ? b!.redirect_uris.filter((x): x is string => typeof x === "string") : [];
  if (!uris.length || uris.length > 5 || !uris.every((u) => redirectOk(br, u))) {
    return json({ error: "invalid_redirect_uri", error_description: `redirect_uris must be https URLs on ${[...br.redirectHosts].join(", ")} (add hosts with --allow-redirect-host)` }, 400);
  }
  const id = `bc_${randomToken(16)}`;
  const name = typeof b?.client_name === "string" ? b.client_name.replace(/[\u0000-\u001f]/g, "").slice(0, 80) : "AI client";
  const created_at = Math.floor(br.now() / 1000);
  try {
    await br.mutate((s) => {
      if (Object.keys(s.clients).length >= MAX_CLIENTS) throw new TooMany();
      s.clients[id] = { redirect_uris: uris, name, created_at };
    });
  } catch (e) {
    if (e instanceof TooMany) return json({ error: "invalid_client_metadata", error_description: "too many registered clients: run `subetha chat bridge reset-clients` (on a Worker, change BRIDGE_CLIENTS_EPOCH)" }, 400);
    throw e;
  }
  return json({ client_id: id, client_id_issued_at: created_at, client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, 201);
}

/** The authorization request's parameters, checked; an error page when the redirect can't be trusted. */
function authParams(br: ChatBridge, p: URLSearchParams): { ok: true; client_id: string; client: ChatBridgeState["clients"][string]; redirect_uri: string; challenge: string; state: string } | { ok: false; res: Response } {
  const client_id = p.get("client_id") ?? "";
  const client = br.state.clients[client_id];
  const redirect_uri = p.get("redirect_uri") ?? "";
  if (!client || !client.redirect_uris.includes(redirect_uri)) return { ok: false, res: page("Can't connect", "<p>Unknown client or redirect address. Connect again from your AI client.</p>", 400) };
  const back = (error: string) => ({ ok: false as const, res: redirect(redirect_uri, { error, state: p.get("state") ?? undefined, iss: br.origin }) });
  if (p.get("response_type") !== "code") return back("unsupported_response_type");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back("invalid_request");
  const resource = p.get("resource");
  if (resource && resource !== br.state.endpoint && resource !== br.origin) return back("invalid_target");
  return { ok: true, client_id, client, redirect_uri, challenge, state: p.get("state") ?? "" };
}

export async function authorizePage(br: ChatBridge, p: URLSearchParams): Promise<Response> {
  const refused = await knowClient(br, p.get("client_id") ?? "");
  if (refused) return refused;
  const a = authParams(br, p);
  if (!a.ok) return a.res;
  const host = new URL(a.redirect_uri).hostname;
  const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
    .map((k) => p.get(k) === null ? "" : `<input type="hidden" name="${k}" value="${escapeHtml(p.get(k)!)}">`).join("");
  return page("Connect an AI client to this SubEtha chat bridge", `
<p><strong>${escapeHtml(a.client.name)}</strong> (returning to <code>${escapeHtml(host)}</code>) asks to use this bridge, which acts as <strong>@${escapeHtml(br.state.handle)}</strong> in <strong>@${escapeHtml(br.state.workspace)}</strong>.</p>
<p class="warn">This bridge decrypts @${escapeHtml(br.state.handle)}'s end-to-end encrypted rooms. The AI client you connect will read their messages in plain text and post as @${escapeHtml(br.state.handle)}. The SubEtha relay still sees only ciphertext.</p>
<form method="post" action="/authorize">${hidden}
<p><label>Connect code (printed by <code>subetha chat bridge init</code>): <input name="connect_code" autocomplete="off" required></label></p>
<p><button name="decision" value="approve">Allow</button> <button name="decision" value="deny" formnovalidate>Deny</button></p>
</form>`);
}

export async function authorizeAnswer(br: ChatBridge, req: Request): Promise<Response> {
  const form = await formOf(req);
  const refused = await knowClient(br, form.get("client_id") ?? "");
  if (refused) return refused;
  const a = authParams(br, form);
  if (!a.ok) return a.res;
  if (form.get("decision") !== "approve") return redirect(a.redirect_uri, { error: "access_denied", state: a.state || undefined, iss: br.origin });
  const now = br.now();
  br.failures = br.failures.filter((t) => t > now - 15 * 60_000);
  if (br.failures.length >= 10) return page("Too many tries", "<p>Too many wrong connect codes. Wait 15 minutes, or restart the bridge.</p>", 429);
  if (!timingSafeEqual(await sha256Hex(normCode(form.get("connect_code") ?? "")), br.connectHash)) {
    br.failures.push(now);
    return page("Wrong connect code", "<p>That isn't this bridge's connect code. Go back and try again.</p>", 403);
  }
  const code = randomToken();
  br.codes.set(await sha256Hex(code), { client_id: a.client_id, redirect_uri: a.redirect_uri, challenge: a.challenge, expires: now + CODE_TTL_MS });
  return redirect(a.redirect_uri, { code, state: a.state || undefined, iss: br.origin });
}

export async function token(br: ChatBridge, req: Request): Promise<Response> {
  const f = await formOf(req);
  const bad = (error: string, d?: string) => json({ error, ...(d ? { error_description: d } : {}) }, 400, { "cache-control": "no-store" });
  const client_id = f.get("client_id") ?? "";
  if (!br.state.clients[client_id]) return json({ error: "invalid_client" }, 401);
  const resource = f.get("resource");
  if (resource && resource !== br.state.endpoint && resource !== br.origin) return bad("invalid_target");
  if (f.get("grant_type") === "authorization_code") {
    const key = await sha256Hex(f.get("code") ?? "");
    const c = br.codes.get(key);
    br.codes.delete(key);
    if (!c || c.expires < br.now() || c.client_id !== client_id || c.redirect_uri !== f.get("redirect_uri")) return bad("invalid_grant");
    const verifier = f.get("code_verifier") ?? "";
    const challenge = base64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(verifier).slice().buffer as ArrayBuffer)));
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || challenge !== c.challenge) return bad("invalid_grant", "PKCE verification failed");
    return json(await issue(br, client_id), 200, { "cache-control": "no-store" });
  }
  if (f.get("grant_type") === "refresh_token") {
    try {
      return json(await issue(br, client_id, f.get("refresh_token") ?? ""), 200, { "cache-control": "no-store" });
    } catch (e) {
      if (e instanceof InvalidGrant) return bad("invalid_grant");
      throw e;
    }
  }
  return bad("unsupported_grant_type");
}

/**
 * New tokens for a client; with `presented`, in exchange for that refresh token (once, even across
 * processes). The exchange's tokens are derived from the token presented, so the same token
 * presented again within REFRESH_GRACE_S, while its successor is unused, gets the same tokens back:
 * an AI client's racing or retried refreshes agree instead of one of them losing the connection.
 */
async function issue(br: ChatBridge, client_id: string, presented?: string) {
  const at = Math.floor(br.now() / 1000);
  const [access, refresh] = presented === undefined ? [`sba_${randomToken()}`, `sbr_${randomToken()}`] : await successors(br, presented);
  const [ak, rk] = [await sha256Hex(access), await sha256Hex(refresh)];
  const key = presented === undefined ? null : await sha256Hex(presented);
  await br.mutate((s) => {
    if (key) {
      const t = s.tokens[key];
      const live = !!t && t.client_id === client_id && t.expires_at * 1000 > br.now();
      if (live && t.kind === "rotated" && t.next === rk && s.tokens[rk]?.kind === "refresh") return;
      if (!live || t.kind !== "refresh") throw new InvalidGrant();
      s.tokens[key] = { client_id, kind: "rotated", expires_at: at + REFRESH_GRACE_S, next: rk };
    }
    s.tokens[ak] = { client_id, kind: "access", expires_at: at + ACCESS_TTL_S };
    s.tokens[rk] = { client_id, kind: "refresh", expires_at: at + REFRESH_TTL_S };
  });
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: "chat" };
}

/** The access and refresh tokens a refresh token is exchanged for: only this bridge (its seed) can compute them. */
async function successors(br: ChatBridge, presented: string): Promise<[string, string]> {
  const secret = utf8.encode(`subetha-bridge-token-successor|${br.secrets.seed ?? br.state.seed ?? ""}`);
  const k = await crypto.subtle.importKey("raw", secret.slice().buffer as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = async (label: string) => base64urlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8.encode(`${label}|${presented}`).slice().buffer as ArrayBuffer)));
  return [`sba_${await mac("access")}`, `sbr_${await mac("refresh")}`];
}


export async function authorized(br: ChatBridge, req: Request): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return false;
  const t = br.state.tokens[await sha256Hex(m[1]!)];
  return !!t && t.kind === "access" && t.expires_at * 1000 > br.now() && !!br.state.clients[t.client_id];
}
