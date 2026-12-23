// Counts the Durable Object rows a piece of work writes, to hold prices to what they cost.
import { env, runInDurableObject } from "cloudflare:test";
import type { Env } from "../src/types.ts";

const E = env as unknown as Env;

export async function measureDoRows<T>(fn: () => Promise<T>): Promise<{ result: T; doRows: number }> {
  type Cursor = { rowsWritten: number };
  const cursors: [string, Cursor][] = [];
  const proto = await runInDurableObject(
    E.ACCOUNT.get(E.ACCOUNT.idFromName("probe-rem")) as unknown as DurableObjectStub,
    (_o, s) => Object.getPrototypeOf(s.storage.sql) as { exec: (...x: unknown[]) => Cursor },
  );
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
  const doRows = cursors.reduce((n, [q, c]) => (/^\s*(CREATE|ALTER|DROP)/.test(q) ? n : n + c.rowsWritten), 0);
  return { result, doRows };
}
