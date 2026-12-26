// What the staging and load scripts share: flags, whether a file was run directly, polling, and
// calling the relay.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `--key value`, `--key=value` and `--flag` ("1").
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a?.startsWith("--")) continue;
    const eq = a.indexOf("=");
    const next = argv[i + 1];
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (next !== undefined && !next.startsWith("--")) { out[a.slice(2)] = next; i++; }
    else out[a.slice(2)] = "1";
  }
  return out;
}

/** Whether a flag was given (`--keep`, `--keep=true`). @param {string | undefined} value */
export const isOn = (value) => value === "1" || value === "true";

/** Whether the module at `url` (its import.meta.url) is the script being run. @param {string} url */
export const isMain = (url) => !!process.argv[1] && fileURLToPath(url) === resolve(process.argv[1]);

/** @param {number} ms @returns {Promise<void>} */
export const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * Calls `fn` until it answers something, or throws after `timeoutMs`.
 * @template T
 * @param {() => T | null | undefined | false | Promise<T | null | undefined | false>} fn
 * @param {{ timeoutMs?: number, intervalMs?: number, label?: string, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<T>}
 */
export async function pollUntil(fn, { timeoutMs = 30_000, intervalMs = 500, label = "condition", sleep = wait } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fn();
    if (res !== undefined && res !== null && res !== false) return res;
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await sleep(intervalMs);
  }
}

/**
 * What the scripts need of fetch, so that a test can stand in for it.
 * @typedef {(url: string, init?: RequestInit) => Promise<Response>} Fetch
 */

/**
 * Calls a relay: `api(path, { method, json, headers }, token)`, with the client's own token unless
 * another (or null, for none) is given.
 * @param {{ baseUrl: string, token: string, fetchImpl?: Fetch }} client
 */
export function relayClient({ baseUrl, token, fetchImpl = globalThis.fetch }) {
  /**
   * @param {string} path a path, or a whole URL
   * @param {RequestInit & { json?: unknown, headers?: Record<string, string> }} [init]
   * @param {string | null} [as]
   * @returns {Promise<{ status: number, ok: boolean, data: any, text: string }>}
   */
  return async (path, { json, ...init } = {}, as = token) => {
    const r = await fetchImpl(/^https?:\/\//i.test(path) ? path : `${baseUrl}${path}`, {
      ...init,
      headers: { ...(as ? { authorization: `Bearer ${as}` } : {}), ...init.headers, ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, ok: r.ok, data, text };
  };
}
