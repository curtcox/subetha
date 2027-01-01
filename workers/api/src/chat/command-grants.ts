// devicebasedauth.org grants for MCP command handlers (spec/chat.md §3.5): instead of a stored bearer
// token, a command can hold its own credential (delegated-credentials.ts), approved by the person
// who set it up for the handler's host and tool with a monthly limit. SubEtha signs its calls to
// the handler with it.
import type { Hono } from "hono";
import { audit } from "../accounts.ts";
import { actorOf, requireTopics } from "../auth.ts";
import { dbaLinkQueries } from "../dba-links.ts";
import {
  beginEnrollment, delegatedView, finishEnrollment, lifetimeDays, monthlyBudget, RENEW_WITHIN_S, renewDue, revokeDelegated,
  type DelegatedRow, type IssuedCredential,
} from "../delegated-credentials.ts";
import { ApiError, unwrap } from "../errors.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";
import { meterApiRequest } from "../keys.ts";
import type { PriceSku } from "../price-table.ts";
import { ledgerRef } from "../ledger-refs.ts";
import { requireTransformKeys, signedAudienceFetch, unseal, type Access } from "../transform-keys.ts";
import type { Env } from "../types.ts";
import { workspaceStub } from "./durable.ts";
import { body, wsParam } from "./route-helpers.ts";

interface GrantRow extends DelegatedRow { workspace: string; command: string; access: string }

const sealedFor = (ws: string, name: string) => `command:${ws}:${name}`;
const accessOf = (row: GrantRow) => JSON.parse(row.access) as Access;
const getGrant = (env: Env, ws: string, name: string) =>
  env.DB.prepare("SELECT * FROM command_credentials WHERE workspace = ? AND command = ?").bind(ws, name).first<GrantRow>();

function grantView(row: GrantRow) {
  const { audience, action, resource } = accessOf(row);
  return { workspace: row.workspace, command: row.command, audience, action, resource, ...delegatedView(row) };
}

async function activate(env: Env, row: GrantRow, { sealed, payload }: IssuedCredential) {
  await env.DB.prepare("UPDATE command_credentials SET state = 'active', sealed = ?, enrollment_id = NULL, approval_url = NULL, enrollment_expires = NULL, cid = ?, exp = ?, last_error = NULL, updated_at = ? WHERE workspace = ? AND command = ?")
    .bind(sealed, payload.cid, payload.exp, Date.now(), row.workspace, row.command).run();
}

const setState = (env: Env, row: Pick<GrantRow, "workspace" | "command">, state: string, error: string, now = Date.now()) =>
  env.DB.prepare("UPDATE command_credentials SET state = ?, last_error = ?, updated_at = ? WHERE workspace = ? AND command = ?").bind(state, error, now, row.workspace, row.command).run();

/**
 * What signs calls to a command's handler: null when it never had an approved grant (its stored token, if
 * any, is used). A grant that has ended is an error, not a call without authority.
 */
export async function grantFetch(env: Env, ws: string, name: string, handlerUrl: string): Promise<((url: string, init: RequestInit) => Promise<Response>) | null> {
  const row = await getGrant(env, ws, name);
  if (!row?.cid) return null;
  const ended = row.state === "active" ? row.exp !== null && row.exp * 1000 <= Date.now() && "expired" : row.state.replace("_", " ");
  if (ended) throw new ApiError("forbidden", `this command's devicebasedauth.org grant is over (${ended}); whoever set it up can start a new one`);
  const secret = await unseal(env, sealedFor(ws, name), row.sealed);
  const audience = accessOf(row).audience ?? new URL(handlerUrl).host;
  return (url, init) => signedAudienceFetch(secret, audience, url, init);
}

/** Forgets a command's grant and revokes its credential at devicebasedauth.org. */
export async function dropCommandGrant(env: Env, ws: string, name: string): Promise<void> {
  const row = await getGrant(env, ws, name);
  if (!row) return;
  await env.DB.prepare("DELETE FROM command_credentials WHERE workspace = ? AND command = ?").bind(ws, name).run();
  await revokeDelegated(env, sealedFor(ws, name), row);
}

const dropAll = async (env: Env, rows: { workspace: string; command: string }[]) => { for (const r of rows) await dropCommandGrant(env, r.workspace, r.command); };

/** Every grant in a deleted workspace. */
export const dropWorkspaceGrants = async (env: Env, ws: string) =>
  dropAll(env, (await env.DB.prepare("SELECT workspace, command FROM command_credentials WHERE workspace = ?").bind(ws).all<GrantRow>()).results);

/** Every grant an account set up (its resources are deleted). */
export const dropAccountGrants = async (env: Env, accountId: string) =>
  dropAll(env, (await env.DB.prepare("SELECT workspace, command FROM command_credentials WHERE account_id = ?").bind(accountId).all<GrantRow>()).results);

/** The grants a devicebasedauth.org account approved end when it's unlinked. */
export async function endGrantsForUnlinkedDba(env: Env, accountId: string, dbaAccount: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM command_credentials WHERE account_id = ? AND dba_account = ? AND state IN ('active', 'pending')").bind(accountId, dbaAccount).all<GrantRow>();
  for (const row of results) {
    await setState(env, row, "revoked", "devicebasedauth.org account unlinked");
    await revokeDelegated(env, sealedFor(row.workspace, row.command), row);
  }
}

/** Daily: renews grants in their last week; a command whose grant ended or was refused can't call its handler. */
export async function renewCommandGrants(env: Env, now = Date.now(), limit = 50): Promise<{ renewed: number; stopped: number }> {
  const { results } = await env.DB.prepare("SELECT * FROM command_credentials WHERE state = 'active' AND exp < ? ORDER BY exp LIMIT ?").bind(Math.floor(now / 1000) + RENEW_WITHIN_S, limit).all<GrantRow>();
  return renewDue(env, results, {
    what: "command's grant",
    name: (row) => sealedFor(row.workspace, row.command),
    access: accessOf,
    ref: (row) => ledgerRef("cmdr", row.workspace, row.command, row.exp),
    store: (row, credential) => activate(env, row, credential),
    note: (row, error) => setState(env, row, row.state, error, now),
    stop: (row, state, error) => setState(env, row, state, error, now),
  }, now);
}

/** Queries on command_credentials used outside this module. */
export const commandGrantQueries = {
  exportForAccount: (db: D1Database) => db.prepare("SELECT workspace, command, dba_account, state, access, jkt, cid, exp, last_error, created_at, updated_at FROM command_credentials WHERE account_id = ? ORDER BY workspace, command"),
};

export function registerCommandGrantRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const meter = (c: C, id: string, p: Awaited<ReturnType<PrincipalFn>>, sku?: PriceSku) => meterApiRequest(c.env, id, p, "chat", sku);
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));

  app.post("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    requireTransformKeys(c.env);
    await meter(c, id, p, "chat_setup");
    const cmds = unwrap(await ws(c).listCommands(id, null));
    const cmd = cmds.find((x) => x.name === name);
    if (!cmd) throw new ApiError("not_found", `no command /${name}`);
    if (cmd.handler.type !== "mcp" || !cmd.handler.url || !cmd.handler.tool) {
      throw new ApiError("bad_request", "DBA grants apply only to mcp command handlers");
    }
    const members = unwrap(await ws(c).members(id));
    const self = members.find((m) => m.account === id);
    if (!self || (self.role !== "owner" && self.role !== "admin" && cmd.created_by !== self.handle)) {
      throw new ApiError("forbidden", "only workspace admins or the command creator can manage its DBA grant");
    }
    const link = await dbaLinkQueries.dbaAccountByAccountId(c.env.DB).bind(id).first<{ dba_account: string }>();
    if (!link) throw new ApiError("conflict", "link your devicebasedauth.org account first");
    const b = await body(c).catch(() => ({} as Record<string, unknown>));
    const host = new URL(cmd.handler.url).host;
    const action = typeof b.action === "string" && b.action.trim() ? b.action.trim() : "mcp:tools:call";
    const resource = typeof b.resource === "string" && b.resource.trim() ? b.resource.trim() : `tool:${cmd.handler.tool}`;
    const budget = monthlyBudget(b.budget_usd_per_month === undefined ? 1 : Number(b.budget_usd_per_month), 100, "what the command's calls may spend each month");
    const days = lifetimeDays(b.lifetime_days === undefined ? undefined : Number(b.lifetime_days));
    const access: Access = { audience: host, action, resource, budget_usd_per_month: budget, lifetime_seconds: days * 86400 };

    await dropCommandGrant(c.env, workspace, name);
    const enrollment = await beginEnrollment(c.env, sealedFor(workspace, name), access, link.dba_account, `subetha.us chat @${workspace} /${name}`);
    const now = Date.now();
    await c.env.DB.prepare(
      "INSERT INTO command_credentials (workspace, command, account_id, dba_account, state, access, jkt, sealed, enrollment_id, approval_url, enrollment_expires, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(workspace, name, id, link.dba_account, JSON.stringify(access), ...enrollment, now, now).run();
    const row = (await getGrant(c.env, workspace, name))!;
    await audit(c.env, id, actorOf(p), "chat.command.grant.start", { workspace, command: name, audience: host, action, resource });
    return c.json(grantView(row), 201);
  });

  app.post("/v1/chat/:ws/commands/:name/grant/finish", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p, "chat_change");
    const row = await getGrant(c.env, workspace, name);
    if (!row || row.account_id !== id) throw new ApiError("not_found", "no DBA grant for this command");
    if (row.state === "active") return c.json(grantView(row));
    if (row.state !== "pending") throw new ApiError("conflict", `grant is ${row.state}; start a new one`);
    const done = await finishEnrollment(c.env, sealedFor(workspace, name), row, accessOf(row));
    if (done.status === "pending") return c.json(grantView(row), 202);
    if (done.status !== "approved") {
      await setState(c.env, row, done.status, `enrollment ${done.status}`);
      throw new ApiError("forbidden", `enrollment ${done.status}`);
    }
    await activate(c.env, row, done);
    const updated = (await getGrant(c.env, workspace, name))!;
    await audit(c.env, id, actorOf(p), "chat.command.grant.active", { workspace, command: name, cid: done.payload.cid });
    return c.json(grantView(updated));
  });

  app.get("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p);
    const row = await getGrant(c.env, workspace, name);
    if (!row) throw new ApiError("not_found", "no DBA grant for this command");
    return c.json(grantView(row));
  });

  app.delete("/v1/chat/:ws/commands/:name/grant", async (c) => {
    const p = await principal(c);
    const id = requireTopics(p);
    const workspace = wsParam(c);
    const name = c.req.param("name");
    await meter(c, id, p, "chat_change");
    const row = await getGrant(c.env, workspace, name);
    if (!row) throw new ApiError("not_found", "no DBA grant for this command");
    await dropCommandGrant(c.env, workspace, name);
    await audit(c.env, id, actorOf(p), "chat.command.grant.delete", { workspace, command: name });
    return c.json({ deleted: true });
  });
}
