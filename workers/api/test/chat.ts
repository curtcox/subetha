// SubEtha Chat fixtures: workspaces with members, the operator's policy, and MCP tool calls.
import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import type { Env } from "../src/types.ts";
import { BASE, bootstrap, call, expectConforms, type Json } from "./helpers.ts";

type Account = Awaited<ReturnType<typeof bootstrap>>;

/** Sets the operator's chat policy; `clearOperatorPolicy` in afterEach undoes it. */
export const operator = (mechanisms: Record<string, string | null>, reason?: string) =>
  SELF.fetch(`${BASE}/v1/chat/operator/policy`, {
    method: "PUT", headers: { "x-operator-token": "operator-test", "content-type": "application/json" }, body: JSON.stringify({ mechanisms, ...(reason ? { reason } : {}) }),
  });
export const clearOperatorPolicy = () => (env as unknown as Env).DB.prepare("DELETE FROM chat_operator_policy").run();

/** Joins `who` to a workspace as `handle`, with an invite its owner makes. */
export async function join(ws: string, owner: Account, who: Account, handle: string, invite: Json = {}): Promise<void> {
  const { code } = (await call(owner.token, "POST", `/v1/chat/${ws}/invites`, invite)).body;
  expect((await call(who.token, "POST", `/v1/chat/${ws}/join`, { code, handle })).status).toBe(201);
}

/** A workspace with its owner and Bob, who joined with `code` (an invite others can use too). */
export async function workspace(ws: string, invite: Json = {}) {
  const owner = await bootstrap(ws, 5);
  const bob = await bootstrap(`${ws}-bob`, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  const code = (await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { max_uses: 5, ...invite })).body.code as string;
  expect((await call(bob.token, "POST", `/v1/chat/${ws}/join`, { code, handle: "bob" })).status).toBe(201);
  return { owner, bob, code };
}

/** `workspace`, with a bot member (`<ws>-bot`, role and kind bot) as well. */
export async function workspaceWithBot(ws: string, botHandle: string) {
  const w = await workspace(ws);
  const bot = await bootstrap(`${ws}-bot`, 5);
  await join(ws, w.owner, bot, botHandle, { role: "bot", kind: "bot" });
  return { ...w, bot };
}

/** ChatGPT's OAuth client at devicebasedauth.org. */
export const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
/** The approval code in a link's or a bridge's page address. */
export const codeOf = (url: string) => new URL(url).pathname.split("/").pop()!;
export const roster = async (token: string, ws: string) => ((await call(token, "GET", `/v1/chat/${ws}/members`)).body.members as Json[]).map((m) => m.handle).sort();

/** Dot, an agent with an account of its own, joins through a browser invite and keeps the token the link gives. */
export async function inviteDot(ws: string, owner: Account): Promise<Account> {
  const inv = await call(owner.token, "POST", `/v1/chat/${ws}/invites`, { kind: "agent", max_uses: 1, credit_usd: 1 });
  expect(inv.status).toBe(201);
  const joined = await call(null, "POST", new URL(inv.body.url).pathname, { handle: `${ws}-dot`, name: "Dot" });
  expect(joined.status).toBe(201);
  return { token: joined.body.token, account_id: joined.body.account.id, handle: joined.body.member.handle };
}

/** Calls an MCP tool, and checks its answer against the tool's outputSchema. */
export async function rawTool(token: string, name: string, args: Json): Promise<{ isError: boolean; text: string; data: Json }> {
  const r = await call(token, "POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  expect(r.status).toBe(200);
  const res = r.body.result as Json;
  await expectConforms(name, res);
  return { isError: res.isError, text: res.content[0].text, data: res.structuredContent };
}
/** What an MCP tool that must succeed answers. */
export async function tool(token: string, name: string, args: Json): Promise<Json> {
  const r = await rawTool(token, name, args);
  if (r.isError) throw new Error(`${name}: ${r.text}`);
  return r.data;
}
