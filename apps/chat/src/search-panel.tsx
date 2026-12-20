// Search (spec/chat.md §10.2, CHAT_PLAN.md S4): the search box, the panel and its results.
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { ChatSearchResult } from "@subetha/sdk/chat";
import { DocLink } from "./privacy.tsx";
import { type SearchSort } from "./route.ts";
import { addFilter, filterGroups, removeChip, searchChips } from "./search-filters.ts";
import * as S from "./store.ts";
import { bare } from "./home.tsx";
import { dmLabel } from "./sidebar.tsx";

/** The sidebar's search box: Enter searches the workspace (or every workspace, if that's the scope) and opens the results. */
export function SearchBox({ ws }: { ws: string }) {
  const [q, setQ] = useState("");
  const label = S.searchAll.value ? "Search all workspaces" : `Search @${ws}`;
  return (
    <form class="search-box" role="search" onSubmit={(e) => { e.preventDefault(); if (q.trim()) void S.runSearch(q.trim(), S.searchSort.value, false, S.searchAll.value); }}>
      <input id="searchBox" type="search" placeholder={label} aria-label={label} value={q} onInput={(e) => setQ(e.currentTarget.value)} />
    </form>
  );
}

/** Home's search box: always every workspace. */
export function HomeSearch() {
  const [q, setQ] = useState("");
  return (
    <form class="card search-home" role="search" onSubmit={(e) => { e.preventDefault(); if (q.trim()) void S.runSearch(q.trim(), S.searchSort.value, false, true); }}>
      <label for="homeSearch">Search all your workspaces</label>
      <div class="row">
        <input id="homeSearch" type="search" value={q} onInput={(e) => setQ(e.currentTarget.value)} placeholder='e.g. deploy from:me' />
        <button type="submit" class="small">Search</button>
      </div>
    </form>
  );
}

const SEARCH_HELP = 'Words, "phrases", -exclude, prefix*, in:#channel, in:@workspace, from:@someone (or from:me), with:@someone (DMs), mentions:@someone (or mentions:me), to:me (mentions of you and @here/@channel/@everyone), on:/before:/after:/during: a date (2026-03-01, 2026-03, today), has:link, has:file, has:image, has:video, has:audio, has:pdf, is:thread (replies), is:root, is:dm, is:channel, is:system.';

const SKIP_REASONS: Record<string, string> = {
  search_off: "search is off there", insufficient_balance: "its owner's balance is too low", spend_cap_exceeded: "its owner's spending is capped",
  too_many: "too many workspaces; narrow with in:@workspace", unavailable: "it couldn't be searched just now",
};

export function SearchPanel() {
  const w = S.workspace.value;
  const all = S.searchAll.value || !w;
  const results = S.searchResults.value;
  const [q, setQ] = useState(S.searchQuery.value);
  useEffect(() => setQ(S.searchQuery.value), [S.searchQuery.value]);
  const sort = S.searchSort.value;
  const run = (text: string, o: { all?: boolean; sort?: SearchSort } = {}) => { if (text.trim()) void S.runSearch(text.trim(), o.sort ?? sort, false, o.all ?? all); };
  const sorts: SearchSort[] = !all && w?.semantic_search ? ["recent", "relevant", "semantic"] : ["recent", "relevant"];
  const chips = searchChips(q);
  const groups = filterGroups({
    all, workspaces: S.workspaces.value.map((x) => bare(x.workspace)),
    channels: w ? w.channels.filter((c) => !c.archived && !c.encrypted).map((c) => c.name) : [],
    members: w ? w.members.map((m) => m.handle) : [], ...(w ? { self: w.you.handle } : {}),
  });
  const encryptedHere = !!w && (w.channels.some((c) => c.encrypted) || w.dms.some((d) => d.encrypted));
  const scopeName = all ? "your workspaces" : `@${w!.ws}`;
  const skipped = S.searchSkipped.value;
  return (
    <div class="panel" role="region" aria-label="Search">
      <header class="room-head">
        <h2>Search</h2>
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.closeSearch()}>✕</button>
      </header>
      <div class="panel-body">
        {w && (
          <span role="radiogroup" aria-label="Where to search" class="seg search-scope">
            {([false, true] as const).map((a) => (
              <button key={String(a)} role="radio" aria-checked={all === a} class={`link small${all === a ? " on" : ""}`} id={a ? "searchScopeAll" : "searchScopeWs"}
                onClick={() => { S.setSearchAll(a); if (S.searchQuery.value) run(S.searchQuery.value, { all: a }); }}>{a ? "All workspaces" : `This workspace (@${w.ws})`}</button>
            ))}
          </span>
        )}
        <form class="search-form" role="search" onSubmit={(e) => { e.preventDefault(); run(q); }}>
          <input id="searchQuery" type="search" aria-label="Search query" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
          <button type="submit" class="small">Search</button>
        </form>
        <div class="search-filters">
          {chips.length > 0 && (
            <ul class="filter-chips" aria-label="Filters">
              {chips.map((c) => (
                <li key={c.key}><button class="filter-chip small" aria-label={`Remove filter ${c.label}`} onClick={() => { const t = removeChip(q, c.key); setQ(t); run(t); }}>{c.label} <span aria-hidden="true">✕</span></button></li>
              ))}
            </ul>
          )}
          <select id="searchAddFilter" class="small" aria-label="Add a filter" value="" onChange={(e) => {
            const f = e.currentTarget.value;
            e.currentTarget.value = "";
            if (!f) return;
            const t = addFilter(q, f);
            setQ(t);
            run(t);
          }}>
            <option value="">＋ Filter…</option>
            {groups.map((g) => <optgroup key={g.label} label={g.label}>{g.options.map((o) => <option key={o.filter} value={o.filter}>{o.label}</option>)}</optgroup>)}
          </select>
        </div>
        <p class="muted small">{SEARCH_HELP}</p>
        <div class="row search-tools">
          <span role="radiogroup" aria-label="Order" class="seg">
            {sorts.map((s) => (
              <button key={s} role="radio" aria-checked={sort === s} class={`link small${sort === s ? " on" : ""}`} onClick={() => run(S.searchQuery.value, { sort: s })}>{s === "recent" ? "Newest" : s === "relevant" ? "Most relevant" : "By meaning"}</button>
            ))}
          </span>
          <span class="spacer" />
          {!all && S.searchQuery.value && <button class="link small" id="searchFeedBtn" onClick={() => void S.createFeed("search")} title="An RSS, Atom and JSON Feed of new messages matching this search">Feed of this search</button>}
          {all && S.searchQuery.value && <button class="link small" id="searchAllFeedBtn" onClick={() => void S.createPersonalFeed("search")} title="An RSS, Atom and JSON Feed of new messages matching this search in every workspace. You pay for each read.">Feed of this search</button>}
        </div>
        {S.searchError.value && <p class="error small" role="alert">{S.searchError.value}</p>}
        {results === null ? (S.searchBusy.value ? <p class="muted">Searching…</p> : null) : results.length === 0 ? (
          !S.searchError.value && <p class="muted" id="searchEmpty">Nothing in {scopeName} matches {S.searchQuery.value}.</p>
        ) : (
          <ul class="search-results" id="searchResults" aria-label="Results">
            {results.map((r) => <SearchResultRow key={`${r.workspace ?? ""}/${r.id}`} r={r} />)}
          </ul>
        )}
        {S.searchCursor.value && <button class="secondary small" id="searchMoreBtn" disabled={S.searchBusy.value} onClick={() => void S.runSearch(S.searchQuery.value, sort, true, all)}>More results</button>}
        <div class="search-notes" role="status" aria-live="polite">
          {all && results !== null && S.searchSearched.value.length > 0 && <p class="muted small" id="searchSearched">Searched {S.searchSearched.value.map((x) => `@${x}`).join(", ")}.</p>}
          {skipped.length > 0 && (
            <p class="muted small" id="searchSkipped">Not searched: {skipped.map((x, i) => <span key={x.workspace}>{i ? "; " : ""}@{x.workspace} ({SKIP_REASONS[x.reason] ?? x.reason})</span>)}.</p>
          )}
        </div>
        {(all || encryptedHere) && <p class="muted small" id="searchEncrypted">End-to-end encrypted rooms aren't searched: the relay can't read them. <DocLink section="end-to-end-encrypted-channels">How encryption works</DocLink></p>}
      </div>
    </div>
  );
}

/** A snippet with its matches marked. */
function Snippet({ text, marks }: { text: string; marks: [number, number][] }) {
  const parts: ComponentChildren[] = [];
  let at = 0;
  marks.forEach(([a, b], i) => {
    if (a > at) parts.push(text.slice(at, a));
    parts.push(<mark key={i}>{text.slice(a, b)}</mark>);
    at = b;
  });
  if (at < text.length) parts.push(text.slice(at));
  return <span class="snippet">{parts}</span>;
}

function SearchResultRow({ r }: { r: ChatSearchResult }) {
  const u = new URL(r.permalink);
  const w = S.workspace.value;
  // DMs are named by their people where the app knows them: in the open workspace.
  const here = !!w && (!r.workspace || r.workspace === w.ws);
  const room = r.channel ? `#${r.channel}` : here ? dmLabel(w!.dms.find((d) => d.id === r.dm)?.members ?? [], w!.you.handle) : "a DM";
  const where = r.workspace ? `@${r.workspace} · ${room}` : room;
  const time = new Date(r.time * 1000);
  return (
    <li class="search-result" data-id={r.id} {...(r.workspace ? { "data-workspace": r.workspace } : {})}>
      <a href={u.pathname + u.search} aria-label={`${r.workspace ? `@${r.workspace}, ` : ""}${room}, ${r.from.handle ? `@${r.from.handle}` : "someone"}, ${time.toLocaleString()}`}>
        <div class="result-head small">
          <span class="where">{where}</span>
          {r.thread && <span class="muted">in a thread</span>}
          <span class="author">{r.from.handle ? `@${r.from.handle}` : "someone"}</span>
          <span class="muted" title={time.toLocaleString()}>{time.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" })} {time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
        </div>
        <Snippet text={r.snippet} marks={r.marks} />
      </a>
    </li>
  );
}
