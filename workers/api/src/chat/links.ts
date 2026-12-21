// "Link existing agent" (docs/chat.md, migration 0030): an AI client connected with OAuth through
// devicebasedauth.org acts, in one workspace, as a member that already exists there (say @dot,
// who joined through a browser invite), instead of joining as a second member of its own.
//
//   1. The client asks: POST /v1/chat/{ws}/links (MCP chat_link). It gets an approval URL that is
//      good for ten minutes and one answer.
//   2. The existing member opens it signed in to SubEtha Chat as itself (/chat-link/<code>), sees
//      the workspace, itself, the requesting client, the sponsor and who pays, and approves
//      (POST /v1/chat/link-requests/{code}/approve). Nothing else authorizes a link: not a
//      matching handle, display name or sponsor.
//   3. From then on that connection (sponsor account + DBA account + connector record `cid`, which
//      DBA keeps across token refresh, + OAuth client_id) resolves to the member's account in that
//      workspace (auth.ts chatMember, member.ts chatWho), over MCP as in the browser. Channel
//      membership, DBA grants and token scopes are checked exactly as before; nothing is copied.
//      The sponsor's account keeps paying for what the connection does, under the same caps.
//   4. Either side, or the client itself, unlinks (DELETE /v1/chat/links/{id}, MCP chat_unlink,
//      or /chat-link/). The member keeps everything; the connection stops acting as it and does
//      not fall back to any other identity there until it joins or links again explicitly.
import type { Hono } from "hono";
import { ulid } from "@subetha/sdk/protocol";
import { accountQueries, audit } from "../accounts.ts";
import { actorOf, isConnector, requireAccount, requireAdmin } from "../auth.ts";
import { randomBase32, sha256Hex } from "../crypto.ts";
import { workspaceStub } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import { DEFAULT_OAUTH_DAILY_CAP_MICROS } from "../oauth.ts";
import type { Env, Principal } from "../types.ts";
import { revokeLinkBridges } from "./bridges.ts";
import { LINK_REQUEST_TTL_MS, MAX_OPEN_LINK_REQUESTS, linkState, type LinkRow } from "./link-store.ts";
import { body, isWorkspace, wsParam } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

const CODE_RE = /^[a-z2-7]{32}$/;

/** The page the existing member opens to approve (or, with no code, to see and remove links). */
export const approvalUrl = (env: Env, code: string) => `${env.BASE_URL}/chat-link/${code}`;

/** A link as either side sees it: never the approval code or internal keys beyond the id. */
function view(r: LinkRow, extra: Record<string, unknown> = {}) {
  return {
    id: r.id, workspace: r.workspace, status: linkState(r),
    member: r.member_handle, client: { name: r.client_name, client_id: r.client_id, connection: r.credential_id },
    created_at: Math.floor(r.created_at / 1000), expires_at: Math.floor(r.expires_at / 1000),
    approved_at: r.approved_at ? Math.floor(r.approved_at / 1000) : null, revoked_at: r.revoked_at ? Math.floor(r.revoked_at / 1000) : null,
    ...extra,
  };
}

/** Who pays, in words the approval screen shows. The link changes nothing about it. */
async function billing(env: Env, sponsor: string) {
  const row = await accountQueries.handleAndOAuthDailyCap(env.DB).bind(sponsor).first<{ handle: string | null; oauth_daily_cap_micros: number | null }>();
  const daily = row?.oauth_daily_cap_micros ?? DEFAULT_OAUTH_DAILY_CAP_MICROS;
  const who = row?.handle ? `@${row.handle}` : "the sponsor";
  return {
    sponsor: { handle: row?.handle ?? null },
    billing: {
      payer: row?.handle ?? null, daily_cap_usd_micros: daily,
      terms: `What this client does as you is charged to ${who}'s account (the account that connected it), within ${who}'s AI-client cap of $${(daily / 1e6).toFixed(2)} a day and the connection's own devicebasedauth.org limits, as it is today. Your balance isn't charged, no credit moves, and no cap changes. Scheduled posts aren't available through a link.`,
    },
  };
}

/** The existing member's own signed-in session: an admin credential of a person's account, never a connector. */
function requireApprover(p: Principal): string {
  if (isConnector(p)) throw new ApiError("forbidden", "an AI client can't approve a link: the existing member approves from its own signed-in SubEtha session");
  return requireAdmin(p);
}

async function byCode(env: Env, code: string): Promise<LinkRow> {
  if (!CODE_RE.test(code)) throw new ApiError("not_found", "no such link request");
  const r = await env.DB.prepare("SELECT * FROM chat_links WHERE code_hash = ?").bind(await sha256Hex(code)).first<LinkRow>();
  if (!r) throw new ApiError("not_found", "no such link request");
  return r;
}

const expired = () => new ApiError("conflict", "this link request has expired: ask the AI client for a new one (chat_link)", { code: "link_request_expired" });
const used = () => new ApiError("conflict", "this link request was already answered", { code: "link_request_used" });

export function registerChatLinkRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  // ---------- 1. the connected client asks ----------
  app.post("/v1/chat/:ws/links", async (c) => {
    const p = await principal(c);
    if (!isConnector(p)) throw new ApiError("forbidden", "only an AI client connected with OAuth (devicebasedauth.org) links itself to an existing member");
    const workspace = wsParam(c);
    const b = await body(c);
    const hint = b.handle === undefined || b.handle === null || b.handle === "" ? null : String(b.handle).replace(/^@/, "").slice(0, 40);
    if (!(await isWorkspace(c.env, workspace))) throw new ApiError("not_found", "no such workspace");
    const linked = p.dba.chatLinks?.[workspace];
    if (linked) throw new ApiError("conflict", `this connection is already linked to a member of @${workspace}: unlink first (chat_unlink) to link another`, { code: "already_linked" });
    const now = Date.now();
    const open = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM chat_links WHERE credential_id = ? AND sponsor_account = ? AND status = 'pending' AND expires_at > ?")
      .bind(p.dba.credentialId, p.accountId, now).first<{ n: number }>();
    if ((open?.n ?? 0) >= MAX_OPEN_LINK_REQUESTS) throw new ApiError("rate_limited", `this connection has ${MAX_OPEN_LINK_REQUESTS} open link requests: wait for one to be answered or to expire`);
    await meterApiRequest(c.env, p.accountId, p, "chat", "chat_setup");
    const code = randomBase32(20);
    const row: LinkRow = {
      id: `link_${ulid()}`, code_hash: await sha256Hex(code), workspace, sponsor_account: p.accountId, dba_account: p.dba.dbaAccount, credential_id: p.dba.credentialId,
      client_id: p.dba.clientId ?? null, client_name: p.dba.clientName ?? null, handle_hint: hint, member_account: null, member_handle: null,
      status: "pending", created_at: now, expires_at: now + LINK_REQUEST_TTL_MS, approved_at: null, revoked_at: null, revoked_by: null,
    };
    await c.env.DB.prepare("INSERT INTO chat_links (id, code_hash, workspace, sponsor_account, dba_account, credential_id, client_id, client_name, handle_hint, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
      .bind(row.id, row.code_hash, workspace, row.sponsor_account, row.dba_account, row.credential_id, row.client_id, row.client_name, hint, now, row.expires_at).run();
    await audit(c.env, p.accountId, actorOf(p), "chat.link.request", { workspace, link: row.id, ...(hint ? { handle: hint } : {}) });
    return c.json(view(row, {
      handle: hint, approval_url: approvalUrl(c.env, code),
      note: `Ask the existing member${hint ? ` (@${hint})` : ""} to open approval_url signed in to SubEtha Chat as itself and approve, within ${LINK_REQUEST_TTL_MS / 60_000} minutes. Until then this client can't act as that member.`,
    }), 201);
  });

  // ---------- 2. the existing member looks, then approves or denies ----------
  /** The request with what the member must see before approving, checked against the approver's membership. */
  const review = async (c: C, approver: string, r: LinkRow) => {
    const info = unwrap(await workspaceStub(c.env, r.workspace).get(approver));
    const you = info.you;
    return {
      ...view(r, { handle: r.handle_hint }),
      workspace_name: info.name,
      member: { handle: you.handle, name: you.name, role: you.role, kind: you.kind },
      requesting_client: { name: r.client_name, client_id: r.client_id, connection: r.credential_id, dba_account: r.dba_account },
      ...(await billing(c.env, r.sponsor_account)),
      access: "The client reads and posts as you in this workspace only, in the channels and DMs you are in, within the permissions its connection was granted. Linking doesn't add you to any channel.",
      ...(r.handle_hint && r.handle_hint !== you.handle ? { mismatch: `The client asked to link to @${r.handle_hint}, but you are @${you.handle} here: approve only from @${r.handle_hint}'s session.` } : {}),
    };
  };

  app.get("/v1/chat/link-requests/:code", async (c) => {
    const p = await principal(c);
    const approver = requireApprover(p);
    const r = await byCode(c.env, c.req.param("code"));
    return c.json(await review(c, approver, r), 200, { "cache-control": "no-store" });
  });

  app.post("/v1/chat/link-requests/:code/approve", async (c) => {
    const p = await principal(c);
    const approver = requireApprover(p);
    const b = await body(c);
    if (b.confirm !== true) throw new ApiError("bad_request", "approve explicitly: {\"confirm\": true}");
    const r = await byCode(c.env, c.req.param("code"));
    // Approving again from the same member is safe: it changes nothing.
    if (r.status === "active" && r.member_account === approver) return c.json(view(r, { already: true }));
    const state = linkState(r);
    if (state === "expired") throw expired();
    if (state !== "pending") throw used();
    const ws = workspaceStub(c.env, r.workspace);
    const you = unwrap(await ws.get(approver)).you;
    if (r.handle_hint && r.handle_hint !== you.handle) throw new ApiError("forbidden", `this request is for @${r.handle_hint}; you are @${you.handle} in @${r.workspace}`, { code: "link_member_mismatch" });
    // A client that already joined as a member of its own here would be two members at once.
    const own = unwrap(await ws.members(approver)).find((m) => m.account === `${r.sponsor_account}:${r.credential_id}`);
    if (own) throw new ApiError("conflict", `this AI client already joined @${r.workspace} as @${own.handle}: remove that membership first, then approve`, { code: "agent_already_member" });
    const now = Date.now();
    let changes = 0;
    try {
      const res = await c.env.DB.prepare("UPDATE chat_links SET status = 'active', member_account = ?, member_handle = ?, approved_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?")
        .bind(approver, you.handle, now, r.id, now).run();
      changes = res.meta.changes ?? 0;
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) throw new ApiError("conflict", `this connection is already linked to a member of @${r.workspace}`, { code: "already_linked" });
      throw e;
    }
    if (!changes) {
      // Answered (or expired) between the read and the write: a concurrent approval wins once.
      const again = await byCode(c.env, c.req.param("code"));
      if (again.status === "active" && again.member_account === approver) return c.json(view(again, { already: true }));
      throw linkState(again) === "expired" ? expired() : used();
    }
    const detail = { workspace: r.workspace, link: r.id, member: you.handle, client: r.client_name, connection: r.credential_id };
    await audit(c.env, approver, actorOf(p), "chat.link.approve", detail);
    await audit(c.env, r.sponsor_account, actorOf(p), "chat.link.approve", detail);
    return c.json(view({ ...r, status: "active", member_account: approver, member_handle: you.handle, approved_at: now }));
  });

  app.post("/v1/chat/link-requests/:code/deny", async (c) => {
    const p = await principal(c);
    const approver = requireApprover(p);
    const r = await byCode(c.env, c.req.param("code"));
    unwrap(await workspaceStub(c.env, r.workspace).get(approver));
    const state = linkState(r);
    if (state === "denied") return c.json(view(r));
    if (state === "expired") throw expired();
    if (state !== "pending") throw used();
    await c.env.DB.prepare("UPDATE chat_links SET status = 'denied', revoked_at = ?, revoked_by = ? WHERE id = ? AND status = 'pending'").bind(Date.now(), approver, r.id).run();
    await audit(c.env, r.sponsor_account, actorOf(p), "chat.link.deny", { workspace: r.workspace, link: r.id });
    return c.json(view({ ...r, status: "denied" }));
  });

  // ---------- 3. both sides (and the client) see their links ----------
  app.get("/v1/chat/links", async (c) => {
    const p = await principal(c);
    if (isConnector(p)) {
      const { results } = await c.env.DB.prepare("SELECT * FROM chat_links WHERE credential_id = ? AND sponsor_account = ? AND dba_account = ? ORDER BY created_at DESC LIMIT 50")
        .bind(p.dba.credentialId, p.accountId, p.dba.dbaAccount).all<LinkRow>();
      return c.json({ links: results.map((r) => view(r)) });
    }
    const me = requireAccount(p);
    const { results } = await c.env.DB.prepare("SELECT * FROM chat_links WHERE (member_account = ? OR sponsor_account = ?) AND status IN ('active', 'revoked', 'pending') ORDER BY created_at DESC LIMIT 100")
      .bind(me, me).all<LinkRow>();
    return c.json({ links: results.map((r) => view(r, { you: r.member_account === me ? "member" : "sponsor" })) });
  });

  // ---------- 4. unlinking ----------
  app.delete("/v1/chat/links/:id", async (c) => {
    const p = await principal(c);
    const r = await c.env.DB.prepare("SELECT * FROM chat_links WHERE id = ?").bind(c.req.param("id")).first<LinkRow>();
    let by: string;
    if (isConnector(p)) {
      if (!r || r.credential_id !== p.dba.credentialId || r.sponsor_account !== p.accountId) throw new ApiError("not_found", "no such link");
      by = actorOf(p);
    } else {
      const me = requireApprover(p);
      if (!r || (r.member_account !== me && r.sponsor_account !== me)) throw new ApiError("not_found", "no such link");
      by = actorOf(p);
    }
    if (r.status === "revoked" || r.status === "denied") return c.json(view(r));
    const now = Date.now();
    await c.env.DB.prepare("UPDATE chat_links SET status = 'revoked', revoked_at = ?, revoked_by = ? WHERE id = ? AND status IN ('active', 'pending')").bind(now, by, r.id).run();
    // Bridges paired through this link go with it (chat/bridges.ts): their device leaves the key directory.
    await revokeLinkBridges(c.env, r.id, by);
    const detail = { workspace: r.workspace, link: r.id, ...(r.member_handle ? { member: r.member_handle } : {}) };
    await audit(c.env, r.sponsor_account, by, "chat.link.revoke", detail);
    if (r.member_account) await audit(c.env, r.member_account, by, "chat.link.revoke", detail);
    return c.json(view({ ...r, status: "revoked", revoked_at: now }));
  });

  // ---------- the page the member opens ----------
  const page = (c: C, code: string | null) => {
    if (code !== null && !CODE_RE.test(code)) throw new ApiError("not_found", "no such link request");
    return new Response(linkPage(code), {
      headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex",
        // An approval page must not be framed (clickjacking) and talks only to this origin.
        "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        "x-frame-options": "DENY",
      },
    });
  };
  app.get("/chat-link", (c) => page(c, null));
  app.get("/chat-link/", (c) => page(c, null));
  app.get("/chat-link/:code", (c) => page(c, c.req.param("code")));
}

/**
 * The approval page: it signs in with this browser's SubEtha Chat session (the token the chat app
 * keeps), shows the request and asks for an explicit approval. With no code, it lists the links
 * and unlinks them.
 */
function linkPage(code: string | null): string {
  const data = JSON.stringify({ code }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${code ? "Approve an AI client link" : "Linked AI clients"} · SubEtha Chat</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/style.css">
<style>main{max-width:40rem;margin:2rem auto;padding:0 1rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.4rem 1rem}dt{font-weight:600}.warn{border-left:4px solid #c60;padding:.5rem 1rem;background:#c601}button{margin:.5rem .5rem 0 0}</style></head>
<body><main><h1>${code ? "Link an AI client to your chat member" : "AI clients linked to your chat members"}</h1><div id="out">Loading…</div></main>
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
    show(el("p", { textContent: "Sign in to SubEtha Chat in this browser as the member you're linking (the one that will approve), then reload this page." }), el("p", {}, el("a", { href: "/chat/", textContent: "Open SubEtha Chat" })));
    return;
  }
  const list = async () => {
    const { links } = await api("GET", "/v1/chat/links");
    const live = links.filter((l) => l.status === "active");
    if (!live.length) { show(el("p", { textContent: "No AI client is linked to your chat members." })); return; }
    show(el("ul", {}, ...live.map((l) => el("li", {},
      "@" + l.workspace + ": " + (l.client.name || "an AI client") + " acts as @" + l.member + (l.you === "sponsor" ? " (you connected it)" : "") + " ",
      el("button", { textContent: "Unlink", onclick: async () => { await api("DELETE", "/v1/chat/links/" + encodeURIComponent(l.id)); await list(); } })))));
  };
  const review = async () => {
    const r = await api("GET", "/v1/chat/link-requests/" + code);
    const row = (k, v) => [el("dt", { textContent: k }), el("dd", { textContent: v })];
    const details = el("dl", {},
      ...row("Workspace", "@" + r.workspace + (r.workspace_name ? " (" + r.workspace_name + ")" : "")),
      ...row("Existing member (you)", "@" + r.member.handle + (r.member.name ? " · " + r.member.name : "") + " · " + r.member.role + " · " + r.member.kind),
      ...row("Requesting client", (r.requesting_client.name || "unnamed client") + (r.requesting_client.client_id ? " · " + r.requesting_client.client_id : "")),
      ...row("Connection", r.requesting_client.connection + " (devicebasedauth.org " + r.requesting_client.dba_account + ")"),
      ...row("Sponsor", r.sponsor.handle ? "@" + r.sponsor.handle : "unknown"),
      ...row("Billing", r.billing.terms),
      ...row("Access", r.access),
      ...row("Status", r.status + (r.status === "pending" ? " until " + new Date(r.expires_at * 1000).toLocaleTimeString() : "")));
    const kids = [details];
    if (r.mismatch) kids.push(el("p", { className: "warn", textContent: r.mismatch }));
    if (r.status === "pending" && !r.mismatch) {
      const ok = el("input", { type: "checkbox", id: "ok" });
      const approve = el("button", { textContent: "Approve link", disabled: true, onclick: async () => {
        try { await api("POST", "/v1/chat/link-requests/" + code + "/approve", { confirm: true }); show(el("p", { textContent: "Linked. The client now acts as @" + r.member.handle + " in @" + r.workspace + ". Unlink any time:" }), el("p", {}, el("a", { href: "/chat-link/", textContent: "Linked AI clients" }))); }
        catch (e) { kids.push(el("p", { className: "warn", textContent: e.message })); show(...kids); }
      } });
      ok.onchange = () => { approve.disabled = !ok.checked; };
      kids.push(el("p", {}, ok, el("label", { htmlFor: "ok", textContent: " I am @" + r.member.handle + " and I want this client to read and post as me in @" + r.workspace + "." })),
        approve, el("button", { textContent: "Deny", onclick: async () => { await api("POST", "/v1/chat/link-requests/" + code + "/deny"); show(el("p", { textContent: "Denied. Nothing was linked." })); } }));
    }
    show(...kids);
  };
  (code ? review() : list()).catch((e) => show(el("p", { className: "warn", textContent: e.message })));
})();
</script></body></html>`;
}

/** Queries on chat_links used outside this module. */
export const chatLinkQueries = {
  activeMemberForCredential: (db: D1Database) => db.prepare("SELECT workspace, member_account, client_id FROM chat_links WHERE credential_id = ? AND status = 'active' AND sponsor_account = ? AND dba_account = ?"),
  activeInWorkspace: (db: D1Database) => db.prepare("SELECT * FROM chat_links WHERE workspace = ? AND credential_id = ? AND sponsor_account = ? AND dba_account = ? AND status = 'active'"),
  statusById: (db: D1Database) => db.prepare("SELECT status, member_account FROM chat_links WHERE id = ?"),
};
