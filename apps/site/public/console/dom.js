// Helpers shared by the console's modules: elements, formatting, and browser storage.
/** The element with this id. @type {(id: string) => any} */
export const $ = (id) => document.getElementById(id);
/** Every element matching a selector, in the page or under one element. @type {(selector: string, root?: ParentNode) => any[]} */
export const all = (selector, root = document) => [...root.querySelectorAll(selector)];
/** @param {number} micros */
export const usd = (micros) => `$${(micros / 1e6).toFixed(micros < 10000 ? 6 : 2)}`;

/** @param {string} k @param {string | null} v */
export function store(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
/** @param {string} k */
export function load(k) { try { return localStorage.getItem(k); } catch { return null; } }
/** @param {string} k @param {string | null} [v] */
export function session(k, v) { try { v === undefined ? null : v === null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); return sessionStorage.getItem(k); } catch { return null; } }

/** @param {number | null | undefined} micros */
export const toUsdInput = (micros) => (micros == null ? "" : String(micros / 1e6));
/** @param {string} v */
export const fromUsdInput = (v) => (v.trim() === "" ? null : Math.round(Number(v) * 1e6));
/** The items of a comma-separated field. @param {string} v */
export const listOf = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
/** @param {string} v */
export const transportsOf = (v) => /** @type {import("@subetha/sdk").Transport[]} */ (listOf(v));
/** @param {string} v */
export const transportsOrNull = (v) => { const xs = transportsOf(v); return xs.length ? xs : null; };

/** What to show for a failed call: the API's error code and message. @param {unknown} e */
export const errorText = (e) => {
  const err = /** @type {{ code?: unknown; message?: unknown } | null | undefined} */ (e);
  return `${err?.code ?? "error"}: ${err?.message}`;
};
/** An error's message, or its string form. @param {unknown} e */
export const errorMessage = (e) => (e instanceof Error ? e.message : typeof e === "object" && e !== null && "message" in e ? String(/** @type {{ message?: unknown }} */ (e).message ?? "") : String(e ?? ""));

/** @param {number | string | null | undefined} ms */
export const when = (ms) => (ms ? new Date(ms).toLocaleString() : "");
