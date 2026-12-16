// Semantic search's part of a workspace's SearchDO (spec/chat.md §10.2.2, CHAT_PLAN.md V1–V11): an
// embedding per message, made by Cloudflare Workers AI, kept beside the keyword index and compared
// with the query's by a plain scan. Off unless the workspace's owner turns it on.
import type { Env } from "../types.ts";

/** The embedding model. Vectors of different models can't be compared: changing it re-embeds everything. */
export const EMBED_MODEL = "@cf/baai/bge-m3";
/** The newest messages that have an embedding; a search scans at most this many. */
export const MAX_VECTORS = 20_000;
/** Messages embedded per call, and calls per alarm. */
export const EMBED_BATCH = 50;
export const EMBED_CALLS = 10;
/** Characters of a message (and of a query) the model reads: what the prices allow for. */
export const EMBED_CHARS = 2000;
/** How long to wait after a call fails or the owner can't pay. */
export const EMBED_RETRY_MS = 3_600_000;

export const SEMANTIC_SCHEMA = `CREATE TABLE IF NOT EXISTS vecs (rowid INTEGER PRIMARY KEY, v BLOB NOT NULL);
  CREATE TABLE IF NOT EXISTS vec_todo (n INTEGER PRIMARY KEY AUTOINCREMENT, doc INTEGER UNIQUE NOT NULL);`;

/** The part of the Workers AI binding this uses. */
export interface Embedder { run(model: string, input: { text: string[] }): Promise<unknown> }

/** Whether this relay has an embedding model at all (`wrangler dev` and the tests have none of their own). */
export const semanticAvailable = (env: Env): boolean => !!env.AI;

/** Unit length, then one signed byte per dimension: a quarter of the size, and close enough to rank by. */
export function quantize(v: readonly number[]): Int8Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const k = sum > 0 ? 127 / Math.sqrt(sum) : 0;
  return Int8Array.from(v, (x) => Math.round(x * k));
}

/** Cosine similarity of two quantized vectors, or null if they can't be compared. */
export function similarity(a: Int8Array, b: Int8Array): number | null {
  if (a.length !== b.length) return null;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot / (127 * 127);
}

/** One vector per text. Throws unless the model answers exactly that. */
export async function embed(env: Env, texts: string[]): Promise<Int8Array[]> {
  if (!env.AI) throw new Error("no embedding model here");
  const r = (await env.AI.run(EMBED_MODEL, { text: texts.map((t) => [...t].slice(0, EMBED_CHARS).join("")) })) as { data?: unknown };
  const data = r?.data;
  const dims = Array.isArray(data) && Array.isArray(data[0]) ? (data[0] as unknown[]).length : 0;
  if (!Array.isArray(data) || data.length !== texts.length || !dims || dims > 4096 || !data.every((v) => Array.isArray(v) && v.length === dims && v.every((x) => Number.isFinite(x)))) {
    throw new Error("the embedding model gave an unexpected answer");
  }
  return (data as number[][]).map(quantize);
}
