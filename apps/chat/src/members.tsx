// Who is in the open channel, and adding workspace members to it (spec/chat.md §2.2). A private
// channel can't be found by anyone outside it, so this panel is how its members bring people in;
// a private channel with only you in it says so in the room, with a button to here.
import { useState } from "preact/hooks";
import type { ChatMember } from "@subetha/sdk/chat";
import * as S from "./store.ts";

export function ChannelMembersPanel() {
  const w = S.workspace.value!;
  const ch = S.currentChannel.value;
  const inChannel = S.channelMembers.value;
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  if (!ch) return null;
  const label = `${ch.encrypted ? "🔐 " : ch.private ? "🔒 " : "#"}${ch.name}`;
  const here = new Set((inChannel ?? []).map((m) => m.handle));
  const nameOf = new Map(w.members.map((m) => [m.handle, m.name]));
  const byHandle = new Map(w.members.map((m) => [m.handle, m]));
  const q = filter.trim().replace(/^@/, "").toLowerCase();
  const candidates = inChannel === null ? [] : w.members
    .filter((m) => !here.has(m.handle))
    .filter((m) => !q || m.handle.includes(q) || (m.name ?? "").toLowerCase().includes(q));
  const addable = (role: string) => role !== "guest" || S.canAdmin.value;
  const toggle = (h: string, on: boolean) => { const next = new Set(picked); if (on) next.add(h); else next.delete(h); setPicked(next); };
  const chosen = [...picked].filter((h) => !here.has(h));
  const add = async () => {
    setBusy(true);
    try {
      const added = await S.addToChannel(chosen);
      setPicked(new Set(chosen.filter((h) => !added.includes(h))));
      if (added.length) setFilter("");
    } finally { setBusy(false); }
  };
  const canRemove = (m: S.ChannelMember) => S.canAdmin.value && m.handle !== w.you.handle && (ch.name !== "general" || m.role === "guest");

  return (
    <div class="panel" role="region" aria-label={`Members of ${ch.name}`}>
      <header class="room-head">
        <h2 id="membersTitle">Members of {label}</h2>
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button>
      </header>
      <div class="panel-body">
        <p class="muted small" id="membersNote">
          {ch.private
            ? <>Only people in a private channel can see it. Anyone in it can add others from @{w.ws}{S.canAdmin.value ? "" : "; admins add guests"}.</>
            : <>Anyone in @{w.ws} can join #{ch.name} themselves; you can also add them here.</>}
          {ch.encrypted && <> This browser shares the room's key with the devices of the people you add; a device they set up later gets it when someone in the channel has it open.</>}
          {ch.opt_ins?.length ? <> This channel turns on {ch.opt_ins.join(", ")}; people you add decide later whether to accept {ch.opt_ins.length === 1 ? "it" : "them"}.</> : null}
        </p>

        <h3>Add people</h3>
        {inChannel === null ? <p class="muted">Loading…</p> : w.members.every((m) => here.has(m.handle)) ? (
          <p class="muted small" id="everyoneHere">
            Everyone in @{w.ws} is already in {label}.
            {S.canInvite.value && <> <button class="link small" onClick={() => S.openPanel("invite")}>🔗 Invite people to @{w.ws}</button> first, then add them here.</>}
          </p>
        ) : (
          <form class="channel-add" onSubmit={(e) => { e.preventDefault(); if (chosen.length && !busy) void add(); }}>
            <label class="field">
              <span>Find people in @{w.ws}</span>
              <input id="channelAddFilter" type="search" placeholder="Handle or name" autoComplete="off" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
            </label>
            {candidates.some((m) => m.role === "guest") && (
              <p class="muted small" id="guestNote">
                {S.canAdmin.value
                  ? <>Guests can be added only where the channel's <button type="button" class="link small" onClick={() => S.openPanel("policy")}>🛡 policy</button> allows guests.</>
                  : <>Only admins add guests to channels.</>}
              </p>
            )}
            {candidates.length === 0 ? <p class="muted small">Nobody in @{w.ws} outside {label} matches “{filter}”.</p> : (
              <ul class="member-pick" id="channelCandidates" aria-label="People you can add">
                {candidates.map((m) => (
                  <li key={m.handle}>
                    <label class={`check${addable(m.role) ? "" : " disabled"}`} title={addable(m.role) ? undefined : "Only admins add guests to channels"}>
                      <input type="checkbox" value={m.handle} checked={picked.has(m.handle)} disabled={!addable(m.role)} onChange={(e) => toggle(m.handle, e.currentTarget.checked)} />
                      <span class="who"><b>@{m.handle}</b>{m.name && <span class="muted"> {m.name}</span>}{m.kind === "agent" && m.invited_by && <span class="muted small"> · brought by @{m.invited_by}</span>}</span>
                      <RoleTag role={m.role} kind={m.kind} />
                    </label>
                  </li>
                ))}
              </ul>
            )}
            <div class="row">
              <button type="submit" id="channelAddBtn" disabled={!chosen.length || busy}>
                {busy ? "Adding…" : chosen.length ? `Add ${chosen.length === 1 ? `@${chosen[0]}` : `${chosen.length} people`} to ${label}` : `Add to ${label}`}
              </button>
              {chosen.length > 0 && !busy && <button type="button" class="link small" onClick={() => setPicked(new Set())}>Clear</button>}
            </div>
          </form>
        )}

        <h3>In this channel{inChannel ? ` (${inChannel.length})` : ""}</h3>
        {inChannel === null ? <p class="muted">Loading…</p> : (
          <ul class="integrations" id="channelMemberList">
            {inChannel.map((m) => (
              <li key={m.handle}>
                <div><b>@{m.handle}</b>{nameOf.get(m.handle) && <span class="muted"> {nameOf.get(m.handle)}</span>}{m.handle === w.you.handle && <span class="muted"> (you)</span>} <RoleTag role={m.role} kind={m.kind} /></div>
                <div class="muted small">{vouch(byHandle.get(m.handle))}In since {new Date(m.joined_at).toLocaleDateString()}</div>
                {canRemove(m) && <button class="link small danger" aria-label={`Remove @${m.handle} from ${ch.name}`} onClick={() => void S.removeFromChannel(m.handle)}>Remove</button>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * Who vouched for a member (the workspace's member list, spec/chat.md §2.1): agents say who
 * brought them, so several AI clients from one person can be told apart from strangers.
 */
function vouch(m: ChatMember | undefined): string {
  if (!m?.invited_by) return "";
  return `${m.kind === "agent" ? "agent · brought by" : "invited by"} @${m.invited_by} · `;
}

function RoleTag({ role, kind }: { role: string; kind: string }) {
  const text = kind !== "human" ? kind : role === "member" ? "" : role;
  return text ? <span class="badge role">{text}</span> : null;
}

/** In a private channel nobody else can find, the way to bring people in. */
export function AloneInChannel({ label }: { label: string }) {
  return (
    <div class="alone" id="aloneInChannel" role="note">
      <span>Only you are in {label}. It's private, so nobody else can find it until you add them.</span>
      <button class="small" id="aloneAddBtn" onClick={() => S.openPanel("members")}>👥 Add people</button>
    </div>
  );
}
