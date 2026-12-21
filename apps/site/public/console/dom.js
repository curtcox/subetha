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
export const listOrNull = (v) => { const xs = v.split(",").map((s) => s.trim()).filter(Boolean); return xs.length ? xs : null; };

export const when = (ms) => (ms ? new Date(ms).toLocaleString() : "");
