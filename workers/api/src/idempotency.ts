// Idempotency-Key on billable POSTs outside publish (device-based-auth spec/conventions.md):
// repeating a request with the same key has one ledger effect and returns the first response
// (with `X-Duplicate: 1`); reusing a key with another request is `conflict`. Keys are per account
// and kept a day. Publish has its own per-topic store in TopicDO.
import { sha256Hex } from "./crypto.ts";
import { ApiError } from "./errors.ts";
import type { C } from "./http.ts";

export const IDEMPOTENCY_TTL_MS = 86_400_000;
const MAX_KEY = 256;

/** Run `handler` at most once per (account, Idempotency-Key); without the header it just runs. */
export async function idempotent(c: C, accountId: string, handler: () => Promise<Response>): Promise<Response> {
  const key = c.req.header("idempotency-key");
  if (!key) return await handler();
  if (key.length > MAX_KEY) throw new ApiError("bad_request", `Idempotency-Key is limited to ${MAX_KEY} characters`);
  const db = c.env.DB, now = Date.now();
  const hash = await sha256Hex(`${c.req.method} ${new URL(c.req.url).pathname}\n${await c.req.text()}`);
  await db.prepare("DELETE FROM idempotency_keys WHERE account_id = ? AND key = ? AND created_at < ?").bind(accountId, key, now - IDEMPOTENCY_TTL_MS).run();
  const claimed = await db.prepare("INSERT OR IGNORE INTO idempotency_keys (account_id, key, body_hash, created_at) VALUES (?, ?, ?, ?)").bind(accountId, key, hash, now).run();
  if (!claimed.meta.changes) {
    const row = await db.prepare("SELECT body_hash, status, response FROM idempotency_keys WHERE account_id = ? AND key = ?").bind(accountId, key).first<{ body_hash: string; status: number | null; response: string | null }>();
    if (!row || row.body_hash !== hash) throw new ApiError("conflict", "Idempotency-Key reused with a different request");
    if (row.status === null) throw new ApiError("conflict", "a request with this Idempotency-Key is still in progress");
    return new Response(row.response, { status: row.status, headers: { "content-type": "application/json", "x-duplicate": "1" } });
  }
  const forget = () => db.prepare("DELETE FROM idempotency_keys WHERE account_id = ? AND key = ?").bind(accountId, key).run();
  let res: Response;
  try { res = await handler(); } catch (e) { await forget(); throw e; }
  // Refusals and failures change nothing, so the same key may be retried.
  if (res.status >= 400) { await forget(); return res; }
  await db.prepare("UPDATE idempotency_keys SET status = ?, response = ? WHERE account_id = ? AND key = ?").bind(res.status, await res.clone().text(), accountId, key).run();
  return res;
}

/** Queries on idempotency_keys used outside this module. */
export const idempotencyQueries = {
  deleteBefore: (db: D1Database) => db.prepare("DELETE FROM idempotency_keys WHERE created_at < ?"),
};
