// The tab bar. A module that fills a tab registers its loader with onTab.
import { all } from "./dom.js";

const loaders = new Map();
/** Runs load each time the tab is shown. */
export function onTab(name, load) { loaders.set(name, load); }

export function showTab(name) {
  const b = document.querySelector(`#tabs button[data-tab="${name}"]`);
  if (!b) return;
  all("#tabs button").forEach((x) => x.classList.toggle("active", x === b));
  all("[data-panel]").forEach((p) => p.hidden = p.dataset.panel !== name);
  loaders.get(name)?.();
}
all("#tabs button").forEach((b) => b.onclick = () => {
  showTab(b.dataset.tab);
  const hash = new URLSearchParams(location.hash.slice(1));
  hash.set("tab", b.dataset.tab);
  history.replaceState(null, "", `#${hash}`);
});
