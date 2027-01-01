// The workspace home, and the placeholder when no room is open.
import { useState } from "preact/hooks";
import { parseInviteLink } from "@subetha/sdk/chat";
import { t } from "./strings.ts";
import * as S from "./store.ts";
import { OptInPrompt } from "./policy-panel.tsx";
import { HomeSearch } from "./search-panel.tsx";

export function Home() {
  const [name, setName] = useState("");
  const [selectedHandle, setSelectedHandle] = useState("");
  const [jws, setJws] = useState("");
  const [code, setCode] = useState("");
  const [handle, setHandle] = useState("");
  const mine = S.me.value?.handle ?? null;
  const held = [mine, ...(S.me.value?.other_handles ?? [])].filter((handle): handle is string => !!handle);
  const existing = new Set(S.workspaces.value.map((entry) => bare(entry.workspace)));
  const available = held.filter((handle) => !existing.has(handle));
  const selected = available.includes(selectedHandle) ? selectedHandle : available[0];
  return (
    <div class="home">
      <h1>SubEtha Chat</h1>
      {S.workspaces.value.length > 0 && <HomeSearch />}
      {S.needsCredit.value && (
        <div class="card needs-credit" role="status">
          <h2>Add credit to start</h2>
          <p>SubEtha is prepaid and your balance is empty, so chat can't load your workspaces yet. <a href={S.DEPOSIT_URL}>Add credit in the console</a> (from $5), then come back.</p>
        </div>
      )}
      {S.workspaces.value.length > 0 && (
        <div class="card">
          <h2>Your workspaces</h2>
          <ul class="ws-list">
            {S.workspaces.value.map((x) => <li key={x.workspace}><a href={`/chat/@${bare(x.workspace)}`}>@{bare(x.workspace)}</a> <span class="muted">as @{x.handle} · {x.role}</span></li>)}
          </ul>
        </div>
      )}
      <div class="grid2">
        {(selected || (!held.length && !S.me.value?.former_handle)) && (
          <form class="card" onSubmit={(e) => { e.preventDefault(); if (selected) void S.createWorkspace({ workspace: selected, name }); }}>
            <h2>Create a workspace</h2>
            {selected ? (
              <>
                <p class="muted small">Your account pays for fan-out. Members pay for what they post.</p>
                {available.length > 1 && <>
                  <label for="newWsHandle">Workspace handle</label>
                  <select id="newWsHandle" value={selected} onChange={(e) => setSelectedHandle(e.currentTarget.value)}>
                    {available.map((handle) => <option key={handle} value={handle}>@{handle}</option>)}
                  </select>
                </>}
                <label for="newWsName">Name (optional)</label>
                <input id="newWsName" placeholder={selected} value={name} onInput={(e) => setName(e.currentTarget.value)} />
                <button type="submit" id="createWs">Create @{selected}</button>
              </>
            ) : <p class="muted">Set your account's handle in the <a href={S.CONSOLE_URL}>console</a> first; a workspace is named after it.</p>}
          </form>
        )}
        <form class="card" onSubmit={(e) => { e.preventDefault(); void S.joinWorkspace({ workspace: jws, code, handle }); }}>
          <h2>Join with an invite</h2>
          <label for="joinWs">Workspace</label>
          <input id="joinWs" placeholder="acme" value={jws} onInput={(e) => setJws(e.currentTarget.value)} required />
          <label for="joinCode">Invite link or code</label>
          <input id="joinCode" placeholder="https://…/join/@acme/inv_… or inv_…" value={code} onInput={(e) => {
            const v = e.currentTarget.value;
            setCode(v);
            const link = parseInviteLink(v);
            if (link) setJws(link.workspace);
          }} required autocomplete="off" />
          <label for="joinHandle">Your handle there (optional)</label>
          <input id="joinHandle" placeholder={mine ?? ""} value={handle} onInput={(e) => setHandle(e.currentTarget.value)} />
          <button type="submit" id="joinBtn">Join</button>
          {S.pendingOptIns.value?.scope === "workspace" && S.pendingOptIns.value.target === jws.replace(/^@/, "").trim().toLowerCase() && (
            <OptInPrompt where={`@${S.pendingOptIns.value.target}`} onAccept={(ids) => void S.joinWorkspace({ workspace: jws, code, handle, accept: ids })} />
          )}
        </form>
      </div>
    </div>
  );
}

export const bare = (ws: string) => ws.replace(/^@/, "");

export function NoRoom() {
  return <div class="center muted">{t("room.noRoom")}</div>;
}
