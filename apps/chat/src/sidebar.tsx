// The sidebar: workspaces, channels and DMs with their unread badges, and making new ones.
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { CHANNEL_NAME_RE, type ChatRoomUnread } from "@subetha/sdk/chat";
import { DocLink } from "./privacy.tsx";
import { ReportButton } from "./report.tsx";
import { routePath } from "./route.ts";
import { t } from "./strings.ts";
import * as S from "./store.ts";
import { bare } from "./home.tsx";
import { SearchBox } from "./search-panel.tsx";

export function Sidebar() {
  const w = S.workspace.value;
  const r = S.route.value;
  const [form, setForm] = useState<null | "channel" | "dm">(null);
  const current = r.view === "room" ? routePath({ view: "room", ws: r.ws, room: r.room }) : "";
  return (
    <nav class="sidebar" aria-label="Workspaces and channels">
      <div class="ws-switch">
        <select aria-label="Workspace" value={w?.ws ?? ""} onChange={(e) => S.navigate(e.currentTarget.value ? { view: "workspace", ws: e.currentTarget.value } : { view: "home" })}>
          <option value="">All workspaces…</option>
          {S.workspaces.value.map((x) => <option key={x.workspace} value={bare(x.workspace)}>@{bare(x.workspace)}</option>)}
        </select>
      </div>
      {w && (
        <>
          <div class="ws-name" title={w.description}>{w.name}</div>
          <SearchBox ws={w.ws} />
          <Section title="Channels" action={() => setForm(form === "channel" ? null : "channel")} actionLabel="Create a channel">
            {form === "channel" && <NewChannel done={() => setForm(null)} />}
            <ul class="rooms">
              {w.channels.filter((c) => !c.archived).map((c) => {
                const href = routePath({ view: "room", ws: w.ws, room: { channel: c.name } });
                const u = S.unreads.value.get(`c_${c.name}`);
                const hasDraft = S.draftKeys.value.has(href);
                return (
                  <li key={c.name}>
                    <a href={href} class={`${href === current ? "active" : ""}${c.member ? "" : " unjoined"}${unreadClass(u)}`} aria-label={roomAria(`#${c.name}${hasDraft ? " (draft)" : ""}`, u)}>
                      <span class="sigil" title={c.encrypted ? "End-to-end encrypted" : c.private ? "Private" : undefined}>{c.encrypted ? "🔐" : c.private ? "🔒" : "#"}</span><span class="room-name">{c.name}</span>{hasDraft && <span class="draft-dot" title="Unsent draft" aria-hidden="true">✎</span>}<Badge u={u} />
                    </a>
                  </li>
                );
              })}
            </ul>
          </Section>
          <Section title="Direct messages" action={() => setForm(form === "dm" ? null : "dm")} actionLabel="New direct message">
            {form === "dm" && <NewDm done={() => setForm(null)} />}
            <ul class="rooms">
              {w.dms.map((d) => {
                const href = routePath({ view: "room", ws: w.ws, room: { dm: d.id } });
                const u = S.unreads.value.get(`d_${d.id}`);
                const label = dmLabel(d.members, w.you.handle);
                const hasDraft = S.draftKeys.value.has(href);
                return <li key={d.id}><a href={href} class={`${href === current ? "active" : ""}${unreadClass(u)}`} aria-label={roomAria(`${label}${d.encrypted ? " (encrypted)" : ""}${hasDraft ? " (draft)" : ""}`, u)}><span class="sigil" title={d.encrypted ? "End-to-end encrypted" : undefined}>{d.encrypted ? "🔐" : "@"}</span><span class="room-name">{label}</span>{hasDraft && <span class="draft-dot" title="Unsent draft" aria-hidden="true">✎</span>}<Badge u={u} /></a></li>;
              })}
            </ul>
          </Section>
          <div class="side-links">
            <button class={`link small${S.panel.value === "later" ? " on" : ""}`} id="laterBtn" onClick={() => S.openPanel(S.panel.value === "later" ? null : "later")}>🔖 {t("nav.later")}</button>
            <button class={`link small${S.panel.value === "reminders" ? " on" : ""}`} id="remindersBtn" onClick={() => S.openPanel(S.panel.value === "reminders" ? null : "reminders")}>⏰ {t("nav.reminders")}</button>
            <button class={`link small${S.panel.value === "notifications" ? " on" : ""}`} id="notificationsBtn" onClick={() => S.openPanel(S.panel.value === "notifications" ? null : "notifications")}>🔔 {t("nav.notifications")}</button>
            <button class={`link small${S.panel.value === "policy" ? " on" : ""}`} id="policyBtn" onClick={() => S.openPanel(S.panel.value === "policy" ? null : "policy")}>🛡 {t("nav.policy")}</button>
            <button class={`link small${S.panel.value === "integrations" ? " on" : ""}`} id="integrationsBtn" onClick={() => S.openPanel(S.panel.value === "integrations" ? null : "integrations")}>🔌 {t("nav.integrations")}</button>
          </div>
          {S.canInvite.value && (
            <div class="side-actions">
              <button class={`secondary small${S.panel.value === "invite" ? " on" : ""}`} id="inviteBtn" onClick={() => S.openPanel(S.panel.value === "invite" ? null : "invite")}>🔗 {t("nav.invitePeople")}</button>
            </div>
          )}
        </>
      )}
      <ReportButton />
      <div class="signed-in">
        <span title={S.me.value?.id}>{w ? `@${w.you.handle}` : S.me.value?.handle ? `@${S.me.value.handle}` : S.me.value?.id}</span>
        <button class="link" onClick={S.signOut}>{t("app.signOut")}</button>
      </div>
    </nav>
  );
}

/** Bold for unread messages (not in ignored rooms), dimmed when muted or ignored. */
const unreadClass = (u: ChatRoomUnread | undefined) =>
  !u ? "" : `${u.unread > 0 || u.mentions > 0 ? " unread" : ""}${u.level !== "follow" ? ` ${u.level}d` : ""}`;
const roomAria = (name: string, u: ChatRoomUnread | undefined) => {
  if (!u) return name;
  const bits = [u.mentions ? `${u.mentions} mention${u.mentions === 1 ? "" : "s"}` : "", u.unread ? `${u.unread} unread` : "", u.threads ? `${u.threads} thread repl${u.threads === 1 ? "y" : "ies"}` : ""].filter(Boolean);
  return bits.length ? `${name}, ${bits.join(", ")}` : name;
};

function Badge({ u }: { u: ChatRoomUnread | undefined }) {
  const n = (u?.mentions ?? 0) + (u?.threads ?? 0);
  return n > 0 ? <span class={`badge-count${u!.mentions ? "" : " threads"}`} aria-hidden="true">{n > 99 ? "99+" : n}</span> : null;
}

export const dmLabel = (members: string[], self: string) => members.filter((m) => m !== self).join(", ") || `${self} (you)`;

function Section(props: { title: string; action: () => void; actionLabel: string; children: ComponentChildren }) {
  return (
    <section class="side-section">
      <div class="side-head"><span>{props.title}</span><button class="icon" title={props.actionLabel} aria-label={props.actionLabel} onClick={props.action}>+</button></div>
      {props.children}
    </section>
  );
}

/** Why the relay would refuse a channel name as typed, or "" when it's fine or still empty. */
export function channelNameProblem(typed: string): string {
  const name = S.channelNameOf(typed);
  return !name || CHANNEL_NAME_RE.test(name) ? "" : "Use up to 62 letters, digits, - and _. Start with a letter, and end with a letter or digit.";
}

function NewChannel({ done }: { done: () => void }) {
  const [name, setName] = useState("");
  const [priv, setPriv] = useState(false);
  const [enc, setEnc] = useState(false);
  return (
    <form class="side-form" onSubmit={async (e) => { e.preventDefault(); await S.createChannel({ name, private: priv || enc, encrypted: enc }); done(); }}>
      <input aria-label="Channel name" placeholder="channel-name" value={name} onInput={(e) => { setName(e.currentTarget.value); e.currentTarget.setCustomValidity(channelNameProblem(e.currentTarget.value)); }} required />
      <label class="check"><input type="checkbox" checked={priv || enc} disabled={enc} onChange={(e) => setPriv(e.currentTarget.checked)} /> Private</label>
      <label class="check" title="Only members' devices can read it; the relay stores only ciphertext. Search, feeds, webhooks, commands and link previews are off there. Its owner can change this later."><input id="newChannelEncrypted" type="checkbox" checked={enc} onChange={(e) => setEnc(e.currentTarget.checked)} /> End-to-end encrypted</label>
      <DocLink section="at-a-glance" id="newChannelPrivacyHelp">Public, private or encrypted: who can see and read it?</DocLink>
      <button type="submit" class="small">Create</button>
    </form>
  );
}

function NewDm({ done }: { done: () => void }) {
  const [who, setWho] = useState("");
  const [enc, setEnc] = useState(false);
  const w = S.workspace.value!;
  return (
    <form class="side-form" onSubmit={async (e) => { e.preventDefault(); await S.openDm(who.split(/[\s,]+/), { encrypted: enc }); done(); }}>
      <input aria-label="Handles" placeholder="@alice, @bob" value={who} onInput={(e) => setWho(e.currentTarget.value)} list="member-handles" required />
      <label class="check"><input id="newDmEncrypted" type="checkbox" checked={enc} onChange={(e) => setEnc(e.currentTarget.checked)} /> End-to-end encrypted</label>
      <DocLink section="encrypted-direct-messages">What does that mean?</DocLink>
      <datalist id="member-handles">{w.members.filter((m) => m.handle !== w.you.handle).map((m) => <option key={m.handle} value={m.handle} />)}</datalist>
      <button type="submit" class="small">Open</button>
    </form>
  );
}
