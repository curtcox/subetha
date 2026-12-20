// Search (spec/chat.md §10.2).
import { batch, signal } from "@preact/signals";
import { type ChatSearchAllPage, type ChatSearchPage, type ChatSearchResult, type ChatSearchSkipReason } from "@subetha/sdk/chat";
import { routePath, withoutSearch, type Route, type SearchRoute, type SearchSort } from "../route.ts";
import { navigate } from "./navigation.ts";
import { api, panel, route, workspace } from "./state.ts";

const SCOPE_KEY = "subetha.chat.searchScope";
function loadScope(): boolean { try { return sessionStorage.getItem(SCOPE_KEY) === "all"; } catch { return false; } }

export const searchQuery = signal("");
export const searchSort = signal<SearchSort>("recent");
/**
 * Whether searches cover every workspace (CHAT_PLAN.md S4): the panel's toggle, remembered
 * for the browser tab. Search from Home always covers every workspace.
 */
export const searchAll = signal(loadScope());
/** The current search's results (null before one runs), and the cursor of the next page. */
export const searchResults = signal<ChatSearchResult[] | null>(null);
export const searchCursor = signal<string | null>(null);
export const searchBusy = signal(false);
export const searchError = signal<string | null>(null);
/** Across workspaces: those the search covers, and those it couldn't search and why. */
export const searchSearched = signal<string[]>([]);
export const searchSkipped = signal<{ workspace: string; reason: ChatSearchSkipReason }[]>([]);
/** What the shown results are for (scope, order, text), so returning to a search doesn't run it again. */
let searchShown: string | null = null;
let searchSeq = 0;
const searchKey = (q: string, sort: string, all: boolean) => `${all ? "all" : workspace.value?.ws ?? ""}|${sort}|${q}`;

/** Sets the search scope and remembers it for this tab. */
export function setSearchAll(all: boolean) {
  searchAll.value = all;
  try { sessionStorage.setItem(SCOPE_KEY, all ? "all" : "workspace"); } catch { /* ignore */ }
}

/**
 * Names the search in the page's address (or stops naming it, with null) without reloading the
 * page: a new search is a new history entry, so Back returns to the one before.
 */
export function setSearchUrl(s: SearchRoute | null, push: boolean) {
  const cur = route.value;
  if (cur.view === "join") return;
  const base = withoutSearch(cur) as Exclude<Route, { view: "join" }>;
  const next: Route = s ? { ...base, search: cur.view === "home" ? { ...s, all: true } : s } : base;
  const path = routePath(next);
  if (path !== location.pathname + location.search) history[push ? "pushState" : "replaceState"](null, "", path);
  route.value = next;
}

/** A search named by the page's address: shows its results, running it only if they aren't the ones shown. */
export function showSearch(s: SearchRoute) {
  const all = s.all || route.value.view === "home";
  if (searchShown === searchKey(s.q, s.sort, all) && searchResults.value !== null) {
    batch(() => { searchQuery.value = s.q; searchSort.value = s.sort; searchAll.value = all; panel.value = "search"; });
    return;
  }
  void runSearch(s.q, s.sort, false, all, { fromAddress: true });
}

/** Closes the search panel (and takes the search out of the page's address). */
export function closeSearch() {
  const r = route.value;
  if (r.view !== "join" && r.search) navigate(withoutSearch(r), true);
  else panel.value = null;
}

/**
 * Searches the open workspace, or every workspace (`all`, and always from Home), opening the
 * search panel; `more` fetches the next page.
 */
export async function runSearch(q = searchQuery.value, sort = searchSort.value, more = false, all = searchAll.value, o: { fromAddress?: boolean } = {}) {
  const w = workspace.value;
  if (route.value.view === "home" || !w) all = true;
  // By meaning is for one workspace, where its owner turned it on.
  if (sort === "semantic" && (all || !w?.semantic_search)) sort = "recent";
  const seq = ++searchSeq;
  batch(() => {
    searchQuery.value = q;
    searchSort.value = sort;
    searchAll.value = all;
    panel.value = "search";
    searchBusy.value = true;
    searchError.value = null;
    if (!more) { searchResults.value = null; searchCursor.value = null; searchSearched.value = []; searchSkipped.value = []; }
  });
  if (!more && !o.fromAddress) {
    const r = route.value;
    const same = r.view !== "join" && r.search?.q === q && r.search.all === all;
    setSearchUrl({ q, all, sort }, !same);
  }
  try {
    const cursor = more ? searchCursor.value : null;
    const opts = { sort, limit: 25, ...(cursor ? { cursor } : {}) };
    const page: ChatSearchPage & Partial<Pick<ChatSearchAllPage, "searched" | "skipped">> = all ? await api().searchAll(q, { ...opts, sort: sort === "semantic" ? "recent" : sort }) : await api().search(w!.ws, q, opts);
    if (seq !== searchSeq) return;
    searchShown = searchKey(q, sort, all);
    batch(() => {
      searchResults.value = more ? [...(searchResults.value ?? []), ...page.results] : page.results;
      searchCursor.value = page.has_more ? page.cursor ?? null : null;
      if (page.searched) { searchSearched.value = page.searched; searchSkipped.value = page.skipped ?? []; }
    });
  } catch (e) {
    if (seq !== searchSeq) return;
    batch(() => { searchError.value = e instanceof Error ? e.message.replace(/^[a-z_]+: /, "") : String(e); searchResults.value = more ? searchResults.value : []; });
  } finally {
    if (seq === searchSeq) searchBusy.value = false;
  }
}
