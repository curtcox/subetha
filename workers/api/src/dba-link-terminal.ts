// DBA account linking routes (console OIDC, terminal OIDC polling, and DBA device-credential
// linking with `subetha:account:link`, ^dba-link-terminal).
import { confirmationQueries } from "./account-confirm.ts";
import { signinStateQueries } from "./dba-signin.ts";
import { endpointCredentialQueries } from "./as-me.ts";
import { transformQueries } from "./transform-queries.ts";
import type { Hono } from "hono";
import { base64urlEncode } from "@subetha/sdk/protocol";
import { holdsOwnToken, lastWayIn, signinQueries } from "./account-signins.ts";
import { audit, createAccount, getAccount, handleAvailable, validateHandle } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { dbaLinkQueries } from "./dba-links.ts";
import { authenticateDbaCredential, beginDbaOidc, DBA_AUDIENCE, DBA_NAMESPACE, dbaIssuer, dropLinkCache, finishDbaOidc, linkedAccount, PROOF_REPLAY_MS, siteVerifier, verificationError } from "./dba.ts";
import { isDryRun, parseRawJson, requireOnlineDecisions, sha256Base64url, throwOnlineDenial } from "./dba-online.ts";
import { deviceQueries } from "./device-queries.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { endpointQueries } from "./endpoint-queries.ts";
import { ApiError } from "./errors.ts";
import { dropAccountVoiceCredentials } from "./guarded-voice-creds.ts";
import type { C, PrincipalFn, Vars } from "./http.ts";
import { deleteDeviceEndpoints } from "./notify.ts";
import { stageSiteEvent } from "./site-event-producer.ts";
import { tokenQueries } from "./token-queries.ts";
import { tokensRevoked } from "./token-revoke.ts";
import { topicQueries } from "./topic-queries.ts";
import type { Env } from "./types.ts";

const LINK_TTL_MS = 10 * 60_000;
const MAX_PENDING_LINKS = 10;
const LINK_ACTION = `${DBA_NAMESPACE}:account:link`;
const MAX_ONLINE_LINKS_PER_HOUR = 20;

/**
 * Immediately revoke active DBA-backed authority when a DBA account is unlinked or replaced
 * (PRINCIPLES.md §10.2): close open DBA device streams (including enrolled DBA-attached keys)
 * and stop active transforms and as-me endpoint credentials belonging to the old DBA account. The
 * sessions it signed in end too, but for the one that asks: that person is still here.
 */
async function revokeUnlinkedDbaAuthority(env: Env, accountId: string, oldDbaAccount: string, actor: string): Promise<void> {
  const [topics, dbaDevices, transforms, asMeRows] = await Promise.all([
    topicQueries.namesByOwner(env.DB).bind(accountId).all<{ name: string }>(),
    deviceQueries.activeDbaIdsForAccount(env.DB).bind(accountId).all<{ id: string }>(),
    transformQueries.activeTopicsForDbaAccount(env.DB).bind(accountId, oldDbaAccount).all<{ topic: string }>(),
    endpointCredentialQueries.activeIdsForDbaAccount(env.DB).bind(accountId, oldDbaAccount).all<{ endpoint_id: string }>(),
  ]);
  for (const t of topics.results) {
    const stub = topicStub(env, t.name);
    await stub.closeDbaDevices(4403, "devicebasedauth.org account unlinked");
    for (const d of dbaDevices.results) await stub.closeDevice(d.id, 4403, "devicebasedauth.org account unlinked");
  }
  const now = Date.now();
  const sessions = await tokenQueries.revokeSessionsReturning(env.DB).bind(now, accountId, actor.replace(/^token:/, "")).all<{ id: string }>();
  await tokensRevoked(env, accountId, sessions.results.map((s) => s.id), "devicebasedauth.org account unlinked");
  for (const tr of transforms.results) {
    await transformQueries.revokeForUnlinkedDba(env.DB).bind(now, tr.topic, oldDbaAccount).run();
    await topicStub(env, tr.topic).setTransform(null);
  }
  for (const ep of asMeRows.results) {
    await endpointCredentialQueries.revokeForUnlinkedDba(env.DB).bind(now, ep.endpoint_id, oldDbaAccount).run();
    await endpointQueries.unverifyOwned(env.DB).bind(ep.endpoint_id, accountId).run();
  }
}

/**
 * One DBA account opens one SubEtha account. Whoever gets this has just proved the DBA account is
 * theirs, so naming the account it opens tells them nothing they couldn't see by signing in.
 */
async function opensAnother(env: Env, accountId: string): Promise<ApiError> {
  const other = await getAccount(env, accountId);
  return new ApiError("conflict", `that devicebasedauth.org account already opens another SubEtha account (${other?.handle ? `@${other.handle}` : accountId}). To use that one, sign in with it. To use it here instead, unlink it there first, under Devices`);
}

/** Links the DBA account, in place of any other the account had; returns the one it replaced. */
async function completeDbaLink(env: Env, accountId: string, dbaAccount: string, actor: string, via?: string): Promise<{ replaced?: string }> {
  const existing = await dbaLinkQueries.accountIdByDbaAccount(env.DB).bind(dbaAccount).first<{ account_id: string }>();
  if (existing && existing.account_id !== accountId) throw await opensAnother(env, existing.account_id);
  const previous = await dbaLinkQueries.dbaAccountByAccountId(env.DB).bind(accountId).first<{ dba_account: string }>();
  const replacing = !!previous && previous.dba_account !== dbaAccount;
  if (replacing) await stageSiteEvent(env, accountId, { type: "account.link_removed", id: `${previous.dba_account}${Date.now()}`, dbaAccount: previous.dba_account, data: {} });
  await accountStub(env, accountId).payerChanged(true);
  await env.DB.batch([
    dbaLinkQueries.deleteByAccountId(env.DB).bind(accountId),
    dbaLinkQueries.insert(env.DB).bind(dbaAccount, accountId, Date.now()),
  ]);
  if (previous) await dropLinkCache(env, previous.dba_account);
  if (replacing && previous) {
    await deleteDeviceEndpoints(env, accountId, null, "devicebasedauth.org account unlinked");
    await dropAccountVoiceCredentials(env, accountId, "credential_revoked");
    await revokeUnlinkedDbaAuthority(env, accountId, previous.dba_account, actor);
  }
  await accountStub(env, accountId).payerChanged();
  await dropLinkCache(env, dbaAccount);
  await audit(env, accountId, actor, "dba.link", { dba_account: dbaAccount, replaced: previous?.dba_account ?? null, ...(via ? { via } : {}) });
  return replacing ? { replaced: previous.dba_account } : {};
}

function terminalCallbackPage(ok: boolean, message: string, status = 200): Response {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SubEtha — devicebasedauth.org</title><style>body{font-family:system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;line-height:1.5;color:#111}h1{font-size:1.25rem;margin:0 0 .5rem}p{color:#444}</style><h1>${ok ? "Approval received" : "Linking not completed"}</h1><p>${message}</p>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

async function checkDeviceLinkRate(env: Env, dbaAccount: string): Promise<void> {
  const key = `dba-link-rl:${dbaAccount}`;
  const count = Number((await env.CACHE.get(key)) ?? "0");
  if (count >= MAX_ONLINE_LINKS_PER_HOUR) {
    throw new ApiError("rate_limited", "too many link attempts for this devicebasedauth.org account; try again later");
  }
  await env.CACHE.put(key, String(count + 1), { expirationTtl: 3600 });
}

async function authorizeDeviceLink(c: C, rawReq: Request, resource: string, bodySha256: string, dbaAccount: string): Promise<void> {
  if (isDryRun(c)) {
    throw new ApiError("forbidden", `${LINK_ACTION} needs a devicebasedauth.org decision, which dry runs do not make; send the request without dry_run`, { code: "online_decision_required" });
  }
  requireOnlineDecisions(c.env, LINK_ACTION);
  await checkDeviceLinkRate(c.env, dbaAccount);
  const verifier = siteVerifier(c.env);
  let result;
  try {
    result = await verifier.verifyOnline(rawReq, { action: LINK_ACTION, resource, body_sha256: bodySha256 });
  } catch {
    throw new ApiError("provider_unavailable", "could not reach devicebasedauth.org for an online decision", { code: "dba_unavailable" });
  }
  if (!result.allow) throwOnlineDenial(result, LINK_ACTION, resource, 0);
}

export function registerDbaLinkTerminalRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/auth/dba/callback", async (c) => {
    const u = new URL(c.req.url);
    const keep = new URLSearchParams();
    for (const k of ["code", "state", "error", "error_description"]) { const v = u.searchParams.get(k); if (v !== null) keep.set(k, v); }
    const state = u.searchParams.get("state");
    const signin = state ? await signinStateQueries.exists(c.env.DB).bind(state).first() : null;
    if (signin) {
      return new Response(null, { status: 302, headers: { location: `/console/#dba-signin=1&${keep.toString()}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }
    if (state && (await confirmationQueries.exists(c.env.DB).bind(state).first())) {
      return new Response(null, { status: 302, headers: { location: `/console/#dba-confirm=1&${keep.toString()}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    }
    const linkRow = state
      ? await c.env.DB.prepare("SELECT mode, expires_at FROM dba_link_states WHERE state = ?").bind(state).first<{ mode: string; expires_at: number }>()
      : null;
    if (linkRow?.mode === "terminal") {
      if (linkRow.expires_at < Date.now()) {
        return terminalCallbackPage(false, "This terminal link request has expired. Start a new one from your terminal.", 400);
      }
      const code = u.searchParams.get("code");
      const error = u.searchParams.get("error");
      if (!code && !error) {
        return terminalCallbackPage(false, "Missing authorization response from devicebasedauth.org.", 400);
      }
      await c.env.DB.prepare("UPDATE dba_link_states SET callback_code = ?, callback_error = ?, callback_at = ? WHERE state = ? AND callback_at IS NULL")
        .bind(code ?? null, error ?? null, Date.now(), state).run();
      return error
        ? terminalCallbackPage(false, "Linking was cancelled at devicebasedauth.org. Return to your terminal or close this tab.")
        : terminalCallbackPage(true, "Return to your terminal to finish linking your SubEtha account. You can close this tab.");
    }
    return new Response(null, { status: 302, headers: { location: `/console/#dba-callback=1&${keep.toString()}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  });

  app.get("/v1/dba/link", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const row = await dbaLinkQueries.linkByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string; linked_at: number }>();
    return c.json({ linked: !!row, dba_account: row?.dba_account ?? null, linked_at: row?.linked_at ?? null, issuer: dbaIssuer(c.env), audience: DBA_AUDIENCE });
  });

  app.post("/v1/dba/link/start", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown };
    const mode = body.mode === undefined ? "console" : body.mode;
    if (mode !== "console" && mode !== "terminal" && mode !== "device") {
      throw new ApiError("bad_request", "mode must be 'console', 'terminal', or 'device'");
    }
    const now = Date.now();
    await c.env.DB.prepare("DELETE FROM dba_link_states WHERE expires_at < ?").bind(now).run();
    const pending = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM dba_link_states WHERE account_id = ?").bind(accountId).first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING_LINKS) throw new ApiError("rate_limited", "too many link attempts in progress; finish one or wait 10 minutes");
    if (mode === "device") {
      const linkCode = `lnk_${base64urlEncode(crypto.getRandomValues(new Uint8Array(24)))}`;
      await c.env.DB.prepare("INSERT INTO dba_link_states (state, account_id, nonce, verifier, expires_at, mode) VALUES (?, ?, '', '', ?, 'device')")
        .bind(linkCode, accountId, now + LINK_TTL_MS).run();
      return c.json({ link_code: linkCode, mode: "device", expires_in: LINK_TTL_MS / 1000 }, 200, { "cache-control": "no-store" });
    }
    const begun = await beginDbaOidc(c.env);
    await c.env.DB.prepare("INSERT INTO dba_link_states (state, account_id, nonce, verifier, expires_at, mode) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(begun.state.state, accountId, begun.state.nonce, begun.state.verifier, now + LINK_TTL_MS, mode).run();
    return c.json({ url: begun.url, expires_in: LINK_TTL_MS / 1000, ...(mode === "terminal" ? { state: begun.state.state, mode: "terminal" } : {}) }, 200, { "cache-control": "no-store" });
  });

  app.post("/v1/dba/link/finish", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; state?: unknown; error?: unknown };
    if (typeof body.state !== "string" || !body.state) throw new ApiError("bad_request", "state is required");
    const polling = body.code === undefined && body.error === undefined;
    let saved: { account_id: string; nonce: string; verifier: string; expires_at: number; mode?: string; callback_code?: string | null; callback_error?: string | null; callback_at?: number | null } | null;
    let params: URLSearchParams;
    if (polling) {
      const row = await c.env.DB.prepare("SELECT account_id, nonce, verifier, expires_at, mode, callback_code, callback_error, callback_at FROM dba_link_states WHERE state = ?")
        .bind(body.state).first<NonNullable<typeof saved>>();
      if (!row || row.account_id !== accountId || row.mode !== "terminal" || row.expires_at < Date.now()) {
        throw new ApiError("bad_request", "unknown or expired link attempt; start again");
      }
      if (row.callback_at === null || row.callback_at === undefined) {
        return c.json({ linked: false, pending: true, retry_after: 2, expires_in: Math.max(1, Math.ceil((row.expires_at - Date.now()) / 1000)) }, 202, { "cache-control": "no-store" });
      }
      saved = await c.env.DB.prepare("DELETE FROM dba_link_states WHERE state = ? AND account_id = ? RETURNING account_id, nonce, verifier, expires_at, mode, callback_code, callback_error, callback_at")
        .bind(body.state, accountId).first<NonNullable<typeof saved>>();
      if (!saved || saved.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired link attempt; start again");
      params = new URLSearchParams({ state: body.state });
      if (saved.callback_code) params.set("code", saved.callback_code);
      if (saved.callback_error) params.set("error", saved.callback_error);
    } else {
      if (typeof body.code !== "string" && typeof body.error !== "string") throw new ApiError("bad_request", "code and state are required");
      saved = await c.env.DB.prepare("DELETE FROM dba_link_states WHERE state = ? AND mode != 'device' RETURNING account_id, nonce, verifier, expires_at")
        .bind(body.state).first<NonNullable<typeof saved>>();
      if (!saved || saved.account_id !== accountId || saved.expires_at < Date.now()) throw new ApiError("bad_request", "unknown or expired link attempt; start again");
      params = new URLSearchParams({ state: body.state });
      if (typeof body.code === "string") params.set("code", body.code);
      if (typeof body.error === "string") params.set("error", body.error);
    }
    const dbaAccount = await finishDbaOidc(c.env, { state: body.state, params }, saved);
    const replaced = await completeDbaLink(c.env, accountId, dbaAccount, actorOf(p), polling ? "terminal" : undefined);
    return c.json({ linked: true, dba_account: dbaAccount, ...replaced });
  });

  app.post("/v1/dba/link", async (c) => {
    const raw = await c.req.text();
    const body = raw.trim() ? parseRawJson<{ link_code?: unknown; handle?: unknown }>(raw) : {};
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new ApiError("bad_request", "request body must be a JSON object");
    }
    const linkCode = body.link_code === undefined ? null : typeof body.link_code === "string" && body.link_code.length > 0 && body.link_code.length <= 128 ? body.link_code : (() => { throw new ApiError("bad_request", "link_code must be a non-empty string"); })();
    const handle = body.handle === undefined || body.handle === null ? null : validateHandle(body.handle);
    if (linkCode && handle) throw new ApiError("bad_request", "cannot combine link_code and handle");

    const r = await authenticateDbaCredential(c.req.raw, c.env);
    if (!r) throw new ApiError("unauthorized", "a devicebasedauth.org device credential is required");
    if (!r.ok) throw verificationError(r);
    if (r.kind !== "device" || r.payload.svc !== undefined) {
      throw new ApiError("forbidden", "only a devicebasedauth.org device credential may link an account");
    }

    const verifier = siteVerifier(c.env);
    const bodySha256 = await sha256Base64url(raw);

    if (linkCode) {
      const pending = await c.env.DB.prepare("SELECT account_id, expires_at FROM dba_link_states WHERE state = ? AND mode = 'device'")
        .bind(linkCode).first<{ account_id: string; expires_at: number }>();
      if (!pending || pending.expires_at < Date.now()) {
        throw new ApiError("bad_request", "unknown or expired link code; start again");
      }
      const existing = await linkedAccount(c.env, r.dbaAccount);
      if (existing && existing !== pending.account_id) {
        throw await opensAnother(c.env, existing);
      }
      const targetAcct = await getAccount(c.env, pending.account_id);
      const resource = targetAcct?.handle ? `@${targetAcct.handle}` : pending.account_id;
      const local = verifier.decide(r.payload, { action: LINK_ACTION, resource }, { proof: r.proof });
      if (!local.allow && !local.online_required) {
        throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for ${LINK_ACTION} on ${resource}`, { required_scope: LINK_ACTION });
      }
      await authorizeDeviceLink(c, c.req.raw, resource, bodySha256, r.dbaAccount);
      const consumed = await c.env.DB.prepare("DELETE FROM dba_link_states WHERE state = ? AND mode = 'device' RETURNING account_id, expires_at")
        .bind(linkCode).first<{ account_id: string; expires_at: number }>();
      if (!consumed || consumed.expires_at < Date.now()) {
        throw new ApiError("conflict", "link code was already used or expired");
      }
      const replaced = await completeDbaLink(c.env, consumed.account_id, r.dbaAccount, `device:dba:${r.deviceId}`, "device");
      return c.json({ linked: true, created: false, account_id: consumed.account_id, handle: targetAcct?.handle ?? null, dba_account: r.dbaAccount, ...replaced }, 200, { "cache-control": "no-store" });
    }

    const resource = handle ? `@${handle}` : "new";
    const local = verifier.decide(r.payload, { action: LINK_ACTION, resource }, { proof: r.proof });
    if (!local.allow && !local.online_required) {
      throw new ApiError("forbidden", `this devicebasedauth.org credential has no grant for ${LINK_ACTION} on ${resource}`, { required_scope: LINK_ACTION });
    }
    const existing = await linkedAccount(c.env, r.dbaAccount);
    if (existing) {
      if (r.proof && !(await accountStub(c.env, existing).claimNonce(`dpop:${r.proof.jkt}:${r.proof.jti}`, PROOF_REPLAY_MS))) {
        throw new ApiError("unauthorized", "replayed DPoP proof", { dba_code: "replayed_proof" });
      }
      const acct = await getAccount(c.env, existing);
      if (handle && acct?.handle !== handle) {
        throw new ApiError("conflict", `this devicebasedauth.org account already opens a SubEtha account (${acct?.handle ? `@${acct.handle}` : existing}); link without a handle to use it`);
      }
      return c.json({ linked: true, created: false, account_id: existing, handle: acct?.handle ?? null, dba_account: r.dbaAccount }, 200, { "cache-control": "no-store" });
    }
    if (handle && !(await handleAvailable(c.env, handle))) {
      throw new ApiError("conflict", "handle is already taken");
    }
    await authorizeDeviceLink(c, c.req.raw, resource, bodySha256, r.dbaAccount);

    const acct = await createAccount(c.env, { handle, clerkId: null });
    await accountStub(c.env, acct.id).setAccountId(acct.id);
    await dbaLinkQueries.insertIgnore(c.env.DB).bind(r.dbaAccount, acct.id, Date.now()).run();
    await dropLinkCache(c.env, r.dbaAccount);
    await accountStub(c.env, acct.id).payerChanged();
    const linkedId = await linkedAccount(c.env, r.dbaAccount);
    if (!linkedId) throw new ApiError("conflict", "account link raced another; try again");
    if (linkedId === acct.id) {
      const actor = `device:dba:${r.deviceId}`;
      await audit(c.env, acct.id, actor, "account.create", { via: "devicebasedauth.org", device: `dba:${r.deviceId}` });
      await audit(c.env, acct.id, actor, "dba.link", { dba_account: r.dbaAccount, replaced: null, via: "device" });
      return c.json({ linked: true, created: true, account_id: acct.id, handle: acct.handle, dba_account: r.dbaAccount }, 201, { "cache-control": "no-store" });
    }
    const existingAcct = await getAccount(c.env, linkedId);
    return c.json({ linked: true, created: false, account_id: linkedId, handle: existingAcct?.handle ?? null, dba_account: r.dbaAccount }, 200, { "cache-control": "no-store" });
  });

  app.delete("/v1/dba/link", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const linked = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(accountId).first<{ dba_account: string }>();
    if (!linked) throw new ApiError("not_found", "no devicebasedauth.org account is linked");
    const ownToken = await holdsOwnToken(c.env, p);
    if (!ownToken && !(await signinQueries.forAccount(c.env.DB).bind(accountId).first())) throw lastWayIn();
    await stageSiteEvent(c.env, accountId, { type: "account.link_removed", id: `${linked.dba_account}${Date.now()}`, dbaAccount: linked.dba_account, data: {} });
    await accountStub(c.env, accountId).payerChanged(true);
    const row = await dbaLinkQueries.deleteUnlessLast(c.env.DB).bind(accountId, ownToken ? 1 : 0).first<{ dba_account: string }>();
    await accountStub(c.env, accountId).payerChanged();
    if (!row) throw new ApiError("conflict", "the account's sign-ins changed meanwhile; reload and try again");
    await dropLinkCache(c.env, row.dba_account);
    await deleteDeviceEndpoints(c.env, accountId, null, "devicebasedauth.org account unlinked");
    await dropAccountVoiceCredentials(c.env, accountId, "credential_revoked");
    await revokeUnlinkedDbaAuthority(c.env, accountId, row.dba_account, actorOf(p));
    await audit(c.env, accountId, actorOf(p), "dba.unlink", { dba_account: row.dba_account });
    return c.json({ linked: false });
  });
}
