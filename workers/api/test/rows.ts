// Counts the Durable Object rows a piece of work writes, to hold prices to what they cost.
import { env, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/types.ts";

const E = env as unknown as Env;

type Cursor = { rowsWritten: number };
type SqlPrototype = { exec: (...x: unknown[]) => Cursor };
const sqlPrototype = (s: DurableObjectState) => Object.getPrototypeOf(s.storage.sql) as SqlPrototype;

/** Runs `fn`, counting the rows every object writes meanwhile; making and changing tables doesn't count. */
async function counted<T>(proto: SqlPrototype, fn: () => T | Promise<T>): Promise<{ result: T; doRows: number }> {
  const cursors: [string, Cursor][] = [];
  const real = proto.exec;
  proto.exec = function (...x) {
    const c = real.apply(this, x);
    cursors.push([String(x[0]), c]);
    return c;
  };
  let result: T;
  try {
    result = await fn();
  } finally {
    proto.exec = real;
  }
  return { result, doRows: cursors.reduce((n, [q, c]) => (/^\s*(CREATE|ALTER|DROP)/.test(q) ? n : n + c.rowsWritten), 0) };
}

export async function measureDoRows<T>(fn: () => Promise<T>): Promise<{ result: T; doRows: number }> {
  return counted(await runInDurableObject(E.ACCOUNT.get(E.ACCOUNT.idFromName("probe-rem")) as unknown as DurableObjectStub, (_o, s) => sqlPrototype(s)), fn);
}

/** Rows written while `fn` runs, inside an object (runInDurableObject). */
export const rowsWritten = async (s: DurableObjectState, fn: () => unknown): Promise<number> => (await counted(sqlPrototype(s), fn)).doRows;
