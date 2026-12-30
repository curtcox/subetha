// The tab bar. A module that fills a tab registers its loader with onTab.
import { all } from "./dom.js";

/** @type {Map<string, (() => unknown)[]>} */
const loaders = new Map();
/** Runs load each time the tab is shown, with any others the tab has. @param {string} name @param {() => unknown} load */
export function onTab(name, load) { loaders.set(name, [...(loaders.get(name) ?? []), load]); }

/** @param {string} name */
export function showTab(name) {
  const b = document.querySelector(`#tabs button[data-tab="${name}"]`);
  if (!b) return;
  all("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
  all("[data-panel]").forEach((p) => p.hidden = p.dataset.panel !== name);
  for (const load of loaders.get(name) ?? []) load();
}
all("#tabs button").forEach((b) => b.onclick = () => {
  showTab(b.dataset.tab);
  const hash = new URLSearchParams(location.hash.slice(1));
  hash.set("tab", b.dataset.tab);
  history.replaceState(null, "", `#${hash}`);
});
// A link in the page to another tab.
addEventListener("hashchange", () => {
  const tab = new URLSearchParams(location.hash.slice(1)).get("tab");
  if (tab) showTab(tab);
});
