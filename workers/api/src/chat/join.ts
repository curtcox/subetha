// Invite links (spec/chat.md §3.2): `/join/@<workspace>/<code>`, the URL an inviter shares.
//
//   GET   tells whoever opens it what the invite is and how to join: the chat app's join page for
//         browsers, JSON for agents (Accept: application/json or ?format=json), plain text with
//         curl commands for everything else. It never uses the invite up, so link previews are safe.
//   POST  joins. With a credential, as that account (like POST /v1/chat/{ws}/join). With none, it
//         creates an account named by `handle`, joins, and returns the account's first API token,
//         so a person, script or agent with no SubEtha account can join with one request.
//         Takes JSON or a form (`curl -d handle=bob`).
import { escapeHtml } from "@subetha/sdk/protocol";
import type { Hono } from "hono";
import { accountQueries, audit, createAccount, getAccount, validateHandle } from "../accounts.ts";
import { actorOf, callerOf, newTokenSecret, requireAdmin, requireTopics } from "../auth.ts";
import { tokenQueries } from "../token-queries.ts";
import { accountStub, workspaceStub } from "./durable.ts";
import type { InvitePayer, InvitePreview } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { Principal } from "../types.ts";
import { DEAD_LINK, deadLinkHtml, inviteHtml, inviteJson, inviteMeta, inviteText, linkFormat, standalonePage, type LinkFormat } from "./invite-link.ts";
import { wsParam } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

const LINK_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex", vary: "accept" };

/** A join request's fields, from JSON or a form; `accept` may be a comma-separated list in a form. */
async function joinBody(c: C): Promise<Record<string, unknown>> {
  const type = (c.req.header("content-type") ?? "").toLowerCase();
  let b: Record<string, unknown> = {};
  if (type.includes("application/x-www-form-urlencoded") || type.includes("multipart/form-data")) {
    b = Object.fromEntries(Object.entries(await c.req.parseBody()).filter(([, v]) => typeof v === "string"));
  } else {
    const text = await c.req.text();
    if (text.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new ApiError("bad_request", "send JSON ({\"handle\": \"…\"}) or a form (-d handle=…)"); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ApiError("bad_request", "expected a JSON object");
      b = parsed as Record<string, unknown>;
    }
  }
  if (typeof b.accept === "string") b.accept = b.accept.split(",").map((s) => s.trim()).filter(Boolean);
  for (const k of ["handle", "name", "agent"]) if (b[k] === "") delete b[k];
  return b;
}

const links = (base: string, ws: string) => ({ app: `${base}/chat/@${ws}`, channels: `${base}/v1/chat/${ws}/channels`, mcp: `${base}/mcp`, console: `${base}/console/`, docs: `${base}/docs/chat.html` });

/** Joins with an invite code as the caller's own account (the REST join and a signed-in invite link). */
export async function joinAsAccount(c: C, p: Principal, ws: string, b: Record<string, unknown>) {
  const id = requireTopics(p);
  if (typeof b.code !== "string") throw new ApiError("bad_request", "code is required");
  await meterApiRequest(c.env, id, p, "chat", "chat_setup");
  const acct = await getAccount(c.env, id);
  const handle = typeof b.handle === "string" ? b.handle : acct?.handle ?? null;
  const m = unwrap(await workspaceStub(c.env, ws).join(id, { code: b.code, handle, name: b.name, agent: b.agent, accept: b.accept }));
  await audit(c.env, id, actorOf(p), "chat.workspace.join", { workspace: ws, handle: m.handle, ...(m.credit_usd_micros ? { credit_usd_micros: m.credit_usd_micros } : {}) });
  return m;
}

/** Joins with no credential: a new account named `handle`, its member record, and its first token. */
async function joinAsNewAccount(c: C, ws: string, code: string, b: Record<string, unknown>) {
  if (b.handle === undefined) throw new ApiError("bad_request", "pick a handle: it names your new account and you in the workspace (handle=… or {\"handle\": \"…\"}); or send your API token to join with an account you have");
  const handle = validateHandle(b.handle);
  const stub = workspaceStub(c.env, ws);
  const fields = { code, handle, name: b.name, agent: b.agent, accept: b.accept };
  // Check everything the join needs (invite, handle in the workspace, opt-ins) before making an account.
  unwrap(await stub.join("acct_pending", { ...fields, check: true }));
  const acct = await createAccount(c.env, { handle, clerkId: null }).catch((e: unknown) => {
    throw e instanceof ApiError && e.code === "conflict" ? new ApiError("conflict", `@${handle} is taken; pick another handle`) : e;
  });
  await accountStub(c.env, acct.id).setAccountId(acct.id);
  let m;
  try {
    m = unwrap(await stub.join(acct.id, fields));
  } catch (e) {
    // The invite was used up (or the handle taken) since the check: the new account has nothing in it yet.
    await c.env.DB.batch([accountQueries.releaseHandles(c.env.DB).bind(acct.id), accountQueries.deleteById(c.env.DB).bind(acct.id)]);
    throw e;
  }
  const t = await newTokenSecret();
  await tokenQueries.insertForNewAccount(c.env.DB)
    .bind(t.id, acct.id, t.hash, `Joined @${ws} by invite link`, JSON.stringify(["admin"]), Date.now()).run();
  const actor = `invite:${ws}`;
  await audit(c.env, acct.id, actor, "account.create", { via: "invite", workspace: ws, handle });
  await audit(c.env, acct.id, actor, "token.create", { id: t.id, scopes: ["admin"] });
  await audit(c.env, acct.id, actor, "chat.workspace.join", { workspace: ws, handle: m.handle, ...(m.credit_usd_micros ? { credit_usd_micros: m.credit_usd_micros } : {}) });
  return { account: { id: acct.id, handle }, token: t.token, token_id: t.id, member: m };
}

/** The text answer to a successful join (curl's default). */
function joinedText(base: string, ws: string, r: { token?: string; member: { handle: string; role: string; credit_usd_micros: number } }): string {
  const lines = [`Joined @${ws} as @${r.member.handle} (${r.member.role}).`];
  if (r.member.credit_usd_micros) lines.push(`$${(r.member.credit_usd_micros / 1e6).toFixed(2)} of credit was added to your account.`);
  if (r.token) {
    lines.push("", "Your API token (shown once; it is your account's key, so keep it safe):", "", `  export SUBETHA_TOKEN=${r.token}`, "",
      `To sign in elsewhere too, open ${base}/console/, paste the token, and link devicebasedauth.org under Devices.`);
  }
  lines.push("", `In a browser: ${base}/chat/@${ws}`, `Channels:     curl -H "Authorization: Bearer $SUBETHA_TOKEN" ${base}/v1/chat/${ws}/channels`);
  if (r.member.role !== "guest") lines.push(`Post:         curl -H "Authorization: Bearer $SUBETHA_TOKEN" -H "Content-Type: application/json" -d '{"message":"Hello!"}' ${base}/v1/chat/${ws}/channels/general/messages`);
  lines.push(`AI agents:    MCP server ${base}/mcp with the token as a bearer token`, "");
  return lines.join("\n");
}

async function pageHtml(c: C, status: 200 | 404, title: string, description: string, body: string): Promise<Response> {
  const headers = { ...LINK_HEADERS, "content-type": "text/html; charset=utf-8" };
  const app = c.env.ASSETS ? await c.env.ASSETS.fetch(new Request(new URL("/chat/", c.req.url))).catch(() => null) : null;
  if (!app || !app.ok || !(app.headers.get("content-type") ?? "").includes("text/html")) {
    return new Response(standalonePage(title, description, body), { status, headers });
  }
  // The chat app's page, so browsers get the join walkthrough, with the invite in its head and body.
  const head = `<meta name="robots" content="noindex"><meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:type" content="website"><meta property="og:site_name" content="SubEtha Chat">`
    + `<link rel="alternate" type="application/json" href="?format=json"><link rel="alternate" type="text/plain" href="?format=text">`;
  const page = new HTMLRewriter()
    .on("title", { element: (el) => { el.setInnerContent(title); } })
    .on('meta[name="description"]', { element: (el) => { el.setAttribute("content", description); } })
    .on("head", { element: (el) => { el.append(head, { html: true }); } })
    .on("body", { element: (el) => { el.prepend(body, { html: true }); } })
    .transform(new Response(app.body, { headers: app.headers }));
  return new Response(page.body, { status, headers });
}

async function preview(c: C, ws: string, code: string): Promise<InvitePreview | null> {
  try {
    return unwrap(await workspaceStub(c.env, ws).previewInvite(code));
  } catch (e) {
    if (e instanceof ApiError && e.code === "not_found") return null;
    throw e;
  }
}

function deadLink(c: C, format: LinkFormat): Response | Promise<Response> {
  if (format === "json") throw new ApiError("not_found", DEAD_LINK);
  if (format === "text") return new Response(`${DEAD_LINK}\n`, { status: 404, headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" } });
  return pageHtml(c, 404, "Invite link not valid · SubEtha Chat", DEAD_LINK, deadLinkHtml(c.env.BASE_URL));
}

export function registerJoinRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  app.get("/join/:ws/:code", async (c) => {
    const format = linkFormat(c.req.header("accept"), c.req.query("format"));
    let ws: string;
    try { ws = wsParam(c); } catch { return deadLink(c, format); }
    const code = c.req.param("code");
    const p = await preview(c, ws, code);
    if (!p) return deadLink(c, format);
    const base = c.env.BASE_URL, url = `${base}/join/@${ws}/${code}`;
    if (format === "json") return c.json(inviteJson(p, url, base), 200, LINK_HEADERS);
    if (format === "text") return new Response(inviteText(p, url, base), { headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" } });
    const meta = inviteMeta(p);
    return pageHtml(c, 200, meta.title, meta.description, inviteHtml(p, url, base));
  });

  app.post("/join/:ws/:code", async (c) => {
    const ws = wsParam(c), code = c.req.param("code");
    const b = await joinBody(c);
    const p = await principal(c);
    const base = c.env.BASE_URL;
    // JSON for agents and the app (and JSON requests); text for curl's default.
    const json = linkFormat(c.req.header("accept"), c.req.query("format")) !== "text" || (c.req.header("content-type") ?? "").includes("json");
    if (p.kind !== "anonymous") {
      const m = await joinAsAccount(c, p, ws, { ...b, code });
      return json ? c.json({ member: m, credit_usd_micros: m.credit_usd_micros, links: links(base, ws) }, 201, LINK_HEADERS)
        : new Response(joinedText(base, ws, { member: m }), { status: 201, headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" } });
    }
    const r = await joinAsNewAccount(c, ws, code, b);
    if (!json) return new Response(joinedText(base, ws, r), { status: 201, headers: { ...LINK_HEADERS, "content-type": "text/plain; charset=utf-8" } });
    return c.json({
      token: r.token, token_id: r.token_id, note: "The token is shown once and is your account's key: store it securely. Link devicebasedauth.org in the console to sign in without it.",
      account: r.account, member: r.member, credit_usd_micros: r.member.credit_usd_micros, links: links(base, ws),
    }, 201, LINK_HEADERS);
  });
}

/** Who pays for an invite's credit: only an admin-scoped credential may fund one (it moves money). */
export function invitePayer(p: Principal, b: Record<string, unknown>): InvitePayer | undefined {
  if (b.credit_usd === undefined || b.credit_usd === null || b.credit_usd === 0) return undefined;
  try { requireAdmin(p); } catch { throw new ApiError("forbidden", "adding credit to an invite needs an admin-scoped token or a console sign-in"); }
  const caller = callerOf(p);
  return { tokenId: caller.tokenId, caps: { tokenDaily: caller.caps.daily, tokenTotal: caller.caps.total } };
}
