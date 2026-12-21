// Helpers shared by the console's modules: elements, formatting, and browser storage.
/** The element with this id. @type {(id: string) => any} */
export const $ = (id) => document.getElementById(id);
/** Every element matching a selector, in the page or under one element. @type {(selector: string, root?: ParentNode) => any[]} */
export const all = (selector, root = document) => [...root.querySelectorAll(selector)];
export const usd = (micros) => `$${(micros / 1e6).toFixed(micros < 10000 ? 6 : 2)}`;

export function store(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} }
export function load(k) { try { return localStorage.getItem(k); } catch { return null; } }
export function session(k, v) { try { v === undefined ? null : v === null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); return sessionStorage.getItem(k); } catch { return null; } }

export const toUsdInput = (micros) => (micros == null ? "" : String(micros / 1e6));
export const fromUsdInput = (v) => (v.trim() === "" ? null : Math.round(Number(v) * 1e6));
/** The items of a comma-separated field. */
export const listOf = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
export const listOrNull = (v) => { const xs = listOf(v); return xs.length ? xs : null; };

/** What to show for a failed call: the API's error code and message. */
export const errorText = (e) => `${e.code ?? "error"}: ${e.message}`;

export const when = (ms) => (ms ? new Date(ms).toLocaleString() : "");
