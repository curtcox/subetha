// Two accounts of one person, and moving things between them (account-moves.test.ts, account-move-handle.test.ts).
import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import type { Env } from "../src/types.ts";
import { addSignin, auth, BASE, bootstrap, clerkJwt } from "./helpers.ts";

const E = env as unknown as Env;
export type Json = Record<string, any>;
export type Account = Awaited<ReturnType<typeof bootstrap>>;

export async function call(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json", ...headers }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text };
}

/** An account with a Google sign-in, so its owner can confirm it is them. */
export async function person(handle: string, usd = 1): Promise<Account> {
  const a = await bootstrap(handle, usd);
  await addSignin(a.account_id, `user_${handle}`);
  return a;
}
export const confirm = async (a: Account, purpose: string, fva: unknown = [1, -1]) =>
  call(a.token, "POST", "/v1/account/confirm", { purpose, clerk_session_token: await clerkJwt(`user_${a.handle}`, { claims: { fva } }) });

export const dryRun = (from: Account, to: string, more: Json = {}) => call(from.token, "POST", "/v1/account/moves?dry_run=1", { to, topics: "all", ...more });
export async function offer(from: Account, to: Account, more: Json = {}): Promise<Json> {
  const plan = (await dryRun(from, `@${to.handle}`, more)).body;
  const { confirmation } = (await confirm(from, plan.plan_hash)).body;
  const r = await call(from.token, "POST", "/v1/account/moves", { to: `@${to.handle}`, topics: "all", ...more, plan_hash: plan.plan_hash, confirmation });
  expect(r.status, r.text).toBe(201);
  return { ...r.body, plan_hash: plan.plan_hash };
}
export async function accept(to: Account, move: Json) {
  const { confirmation } = (await confirm(to, move.plan_hash)).body;
  return call(to.token, "POST", `/v1/account/moves/${move.id}/accept`, { plan_hash: move.plan_hash, confirmation });
}
export async function moveAll(from: Account, to: Account, more: Json = {}) {
  const move = await offer(from, to, more);
  let r = await accept(to, move);
  expect(r.status, r.text).toBe(200);
  for (let n = 0; r.body.state === "running" && n < 20; n++) r = await call(from.token, "GET", `/v1/account/moves/${move.id}`);
  expect(r.body.state).toBe("done");
  return r.body;
}

/** An accepted, paid move of which nothing has happened yet. */
export async function stuck(a: Account, b: Account, state: "paying" | "running", paid = true, more: Json = {}): Promise<string> {
  const move = await offer(a, b, more), at = Date.now() - 600_000;
  const topics = (await call(b.token, "GET", `/v1/account/moves/${move.id}`)).body.topics as string[];
  if (paid) await accountStub(E, b.account_id).charge(5, `move:${move.id}:${at}`, null, { tokenDaily: null, tokenTotal: null }, true);
  await E.DB.batch([
    E.DB.prepare("UPDATE account_moves SET state = ?, accepted_at = ?, price_micros = 5 WHERE id = ?").bind(state, at, move.id),
    ...[...(more.handle ? [`@${more.handle}`] : []), ...topics].map((t) => E.DB.prepare("INSERT INTO account_move_items (topic, move_id) VALUES (?, ?)").bind(t, move.id)),
  ]);
  return move.id;
}
