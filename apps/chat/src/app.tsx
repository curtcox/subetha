// SubEtha Chat's screens: sign-in, the workspace home, and the sidebar, room and thread panes.
import type { ComponentChildren } from "preact";
import { useComputed } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { parseInviteLink } from "@subetha/sdk/chat";
import type { ChatFeed, PersonalChatFeed, ChatLevel, ChatSearchResult, ChatMechanismView, ChatWebhook, ChatMessage, ChatPolicy, ChatPreview, ChatRoomUnread, MechanismState } from "@subetha/sdk/chat";
import { Composer, type ComposerData } from "./composer.tsx";
import { emojiView, QUICK_REACTIONS } from "./emoji.ts";
import { Emoji, firstLink, MessageBody, type RenderContext } from "./markdown.tsx";
import { formatDuration, formatSize, kindOf, relayFile, thumbUrl, type PreparedAttachment } from "./media.ts";
import { EmojiPicker } from "./picker.tsx";
import { InvitePanel, JoinPage } from "./invite.tsx";
import { AloneInChannel, ChannelMembersPanel } from "./members.tsx";
import { ChannelSettingsPanel, DocLink, EncryptionOffNotice, PrivacyBadge } from "./privacy.tsx";
import { authorName, dayOf, groupsWith } from "./messages.ts";
import { computeVirtualWindow, findNewMessagesIndex } from "./list.ts";
import { outboxForRoom } from "./outbox.ts";
import { collectRoomFiles, filterRoomFiles, type FileFilter } from "./gallery.ts";
import { routePath, type SearchSort } from "./route.ts";
import { addFilter, filterGroups, removeChip, searchChips } from "./search-filters.ts";
import { t } from "./strings.ts";
import * as S from "./store.ts";

export function App() {
  if (S.booting.value) return <div class="center muted">{t("app.loading")}</div>;
  return (
    <>
      {S.route.value.view === "join" ? <JoinPage /> : S.me.value ? <Shell /> : <SignIn />}
      {/* Always there, so screen readers announce what appears in it. */}
      <div class="toast-region" role="status" aria-live="polite">
        {S.toast.value && <div class={`toast${S.toast.value.error ? " error" : ""}`}>{S.toast.value.text}</div>}
      </div>
    </>
  );
}

// ---------- sign-in ----------

function SignIn() {
  const [tkn, setTkn] = useState("");
  const clerkHost = useRef<HTMLDivElement>(null);
  const clerk = S.clerkInstance.value;
  useEffect(() => {
    const el = clerkHost.current;
    if (!clerk || clerk.session || !el) return;
    clerk.mountSignIn(el, { routing: "hash", forceRedirectUrl: "/chat/", signUpForceRedirectUrl: "/chat/" });
    return () => { clerk.unmountSignIn?.(el); };
  }, [clerk]);
  return (
    <div class="signin">
      <div class="card">
        <h1>{t("app.name")}</h1>
        <p class="muted">{t("signin.tagline")}</p>
        {S.clerkRestricted.value && <p class="muted small">Sign-ups are invite-only; existing accounts can sign in below.</p>}
        {clerk && !clerk.session && <div id="clerk-signin" ref={clerkHost} />}
        {S.clerkError.value && <p class="muted small" role="status">{S.clerkError.value}</p>}
        <button id="consoleSignin" onClick={S.signInWithConsole}>{t("signin.consoleButton")}</button>
        <p class="muted small">Signs in with devicebasedauth.org or an API token there, then comes back here.</p>
        <form onSubmit={(e) => { e.preventDefault(); void S.signIn(tkn); }}>
          <label for="token">{t("signin.tokenLabel")}</label>
          <div class="row">
            <input id="token" value={tkn} onInput={(e) => setTkn(e.currentTarget.value)} placeholder="se_…" autocomplete="off" />
            <button id="tokenSignin" type="submit">{t("signin.submit")}</button>
          </div>
        </form>
        <p class="muted small">Signed in to the console with Google or GitHub? Create a token under Tokens there (scopes <code>publish</code> and <code>subscribe</code>) and paste it here.</p>
      </div>
    </div>
  );
}

// ---------- shell ----------

function Shell() {
  const r = S.route.value;
  const ws = S.workspace.value;
  const showThread = !!S.thread.value;
  return (
    <div class={`shell${showThread ? " with-thread" : ""}`}>
      <a class="skip-link" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>{t("app.skipToConversation")}</a>
      <Sidebar />
      <main class="main" id="main" tabIndex={-1}>
        {r.view === "home" && S.panel.value === "search" ? <SearchPanel /> : r.view === "home" || !ws ? <Home /> : S.panel.value === "reminders" ? <RemindersPanel /> : S.panel.value === "later" ? <LaterPanel /> : S.panel.value === "files" ? <FilesPanel /> : S.panel.value === "notifications" ? <NotificationsPanel /> : S.panel.value === "policy" ? <PolicyPanel /> : S.panel.value === "integrations" ? <IntegrationsPanel /> : S.panel.value === "search" ? <SearchPanel /> : S.panel.value === "invite" ? <InvitePanel /> : S.panel.value === "members" ? <ChannelMembersPanel /> : S.panel.value === "settings" ? <ChannelSettingsPanel /> : S.room.value ? <RoomPane /> : <NoRoom />}
      </main>
      {showThread && <ThreadPane />}
    </div>
  );
}

function Sidebar() {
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
      <div class="me">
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

const dmLabel = (members: string[], self: string) => members.filter((m) => m !== self).join(", ") || `${self} (you)`;

function Section(props: { title: string; action: () => void; actionLabel: string; children: ComponentChildren }) {
  return (
    <section class="side-section">
      <div class="side-head"><span>{props.title}</span><button class="icon" title={props.actionLabel} aria-label={props.actionLabel} onClick={props.action}>+</button></div>
      {props.children}
    </section>
  );
}

function NewChannel({ done }: { done: () => void }) {
  const [name, setName] = useState("");
  const [priv, setPriv] = useState(false);
  const [enc, setEnc] = useState(false);
  return (
    <form class="side-form" onSubmit={async (e) => { e.preventDefault(); await S.createChannel({ name, private: priv || enc, encrypted: enc }); done(); }}>
      <input aria-label="Channel name" placeholder="channel-name" value={name} onInput={(e) => setName(e.currentTarget.value)} required pattern="#?[a-zA-Z][a-zA-Z0-9_-]*" />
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

// ---------- home ----------

function Home() {
  const [name, setName] = useState("");
  const [jws, setJws] = useState("");
  const [code, setCode] = useState("");
  const [handle, setHandle] = useState("");
  const mine = S.me.value?.handle ?? null;
  const owns = !!mine && S.workspaces.value.some((x) => bare(x.workspace) === mine);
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
        {!owns && (
          <form class="card" onSubmit={(e) => { e.preventDefault(); if (mine) void S.createWorkspace({ workspace: mine, name }); }}>
            <h2>Create a workspace</h2>
            {mine ? (
              <>
                <p class="muted small">A workspace is your handle: <b>@{mine}</b>. It pays for its channels' fan-out; members pay for what they post.</p>
                <label for="newWsName">Name (optional)</label>
                <input id="newWsName" placeholder={mine} value={name} onInput={(e) => setName(e.currentTarget.value)} />
                <button type="submit" id="createWs">Create @{mine}</button>
              </>
            ) : <p class="muted">Set your account's handle in the <a href="/console/">console</a> first; a workspace is named after it.</p>}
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

const bare = (ws: string) => ws.replace(/^@/, "");

function NoRoom() {
  return <div class="center muted">{t("room.noRoom")}</div>;
}

// ---------- room ----------

function useRenderContext(): RenderContext | null {
  return useComputed(() => {
    const w = S.workspace.value;
    if (!w) return null;
    return {
      ws: w.ws,
      channels: new Map(w.channels.map((c) => [c.name, c.private])),
      handles: new Set(w.members.map((m) => m.handle)),
      self: w.you.handle,
      origin: location.origin,
      emoji: S.customEmoji.value,
      onUnknownEmoji: S.unknownEmoji,
    };
  }).value;
}

function useComposerData(): ComposerData {
  return useComputed(() => {
    const w = S.workspace.value;
    return { ws: w?.ws ?? "", members: w?.members ?? [], channels: (w?.channels ?? []).filter((c) => c.member || !c.private), emoji: S.customEmoji.value, commands: S.commandsFor(S.room.value?.room ?? null) };
  }).value;
}

/** Guests and bots can't add custom emoji; everyone else gets the picker's "Add" form. */
function addEmoji(): { onAddEmoji?: (name: string, bytes: Uint8Array, type: string) => Promise<boolean> } {
  const role = S.workspace.value?.you.role;
  return role && role !== "guest" && role !== "bot" ? { onAddEmoji: S.addCustomEmoji } : {};
}

function RoomPane() {
  const r = S.room.value!;
  const w = S.workspace.value!;
  const ch = S.currentChannel.value;
  const dm = S.currentDm.value;
  const ctx = useRenderContext()!;
  const data = useComposerData();
  const isChannel = "channel" in r.room;
  const name = isChannel ? (r.room as { channel: string }).channel : null;
  const joined = !isChannel || !!ch?.member;
  const title = isChannel ? `${ch?.encrypted ? "🔐 " : ch?.private ? "🔒 " : "#"}${name}` : `${dm?.encrypted ? "🔐 " : ""}${dmLabel(dm?.members ?? [], w.you.handle)}`;
  const encrypted = S.isEncrypted(r.room);
  const keyState = S.roomKeyState.value;

  return (
    <div class="room">
      <header class="room-head">
        <h2 id="roomTitle">{title}</h2>
        {ch ? <PrivacyBadge ch={ch} /> : encrypted && <DocLink section="encrypted-direct-messages" id="e2eeBadge"><span class="badge e2ee" title="End-to-end encrypted: only members' devices can read it. Click for details.">End-to-end encrypted</span></DocLink>}
        {ch?.topic_line && <span class="muted topic-line">{ch.topic_line}</span>}
        <span class="spacer" />
        {ch && (joined
          ? <button class="link small" id="roomMembersBtn" title={ch.private ? "See who's here and add people" : "See who's here"} aria-label={`${ch.member_count} ${ch.member_count === 1 ? "member" : "members"}: see who's here and add people`} onClick={() => S.openPanel("members")}>👥 {ch.member_count}{ch.private ? <span class="add-hint"> · Add people</span> : null}</button>
          : <span class="muted small">{ch.member_count} {ch.member_count === 1 ? "member" : "members"}</span>)}
        {joined && <button class={`link small${S.panel.value === "files" ? " on" : ""}`} id="roomFilesBtn" title="Files shared in this room" aria-label="Files shared in this room" onClick={() => S.openPanel("files")}>📁</button>}
        {joined && <JumpToDate />}
        {joined && <LevelPicker />}
        {joined && isChannel && <button class={`link small${ch?.opt_ins?.length ? " opt" : ""}`} id="roomPolicyBtn" title={ch?.opt_ins?.length ? `Opt-ins here: ${ch.opt_ins.join(", ")}` : "What's allowed in this channel"} onClick={() => S.openPanel("policy")}>🛡{ch?.opt_ins?.length ? ` ${ch.opt_ins.length}` : ""}</button>}
        {joined && (isChannel || encrypted) && <button class={`link small${S.panel.value === "settings" ? " on" : ""}`} id="roomSettingsBtn" title={isChannel ? "Privacy, encryption and key verification" : "Encryption and key verification"} aria-label={isChannel ? "Privacy and encryption settings" : "Encryption and key verification"} onClick={() => S.openPanel("settings")}>{isChannel ? "⚙" : "🔑"}</button>}
        {joined && !encrypted && <button class="link small" id="roomIntegrationsBtn" title="Feeds and webhooks" aria-label="Feeds and webhooks" onClick={() => S.openPanel("integrations")}>🔌</button>}
        <span role="img" class={`live-dot${r.live ? " on" : ""}`} title={r.live ? "Live" : "Connecting…"} aria-label={r.live ? "Live" : "Connecting"} />
        {isChannel && joined && name !== "general" && <button class="link small" onClick={() => void S.leaveChannel(name!)}>Leave</button>}
      </header>
      {!joined ? (
        <div class="center">
          {ch ? (
            <div class="card narrow">
              <p>You haven't joined <b>#{name}</b>.</p>
              {ch.description && <p class="muted">{ch.description}</p>}
              {ch.opt_ins?.length ? <p class="muted small">This channel turns on {ch.opt_ins.join(", ")}; joining means accepting {ch.opt_ins.length === 1 ? "it" : "them"}.</p> : null}
              {S.pendingOptIns.value?.scope === "channel" && S.pendingOptIns.value.target === name
                ? <OptInPrompt where={`#${name}`} onAccept={(ids) => void S.joinChannel(name!, ids)} />
                : <button id="joinChannel" onClick={() => void S.joinChannel(name!)}>Join #{name}</button>}
            </div>
          ) : <p class="muted">This channel doesn't exist, or it's private.</p>}
        </div>
      ) : (
        <>
          {isChannel && ch && !ch.archived && <BookmarksBar />}
          {ch?.private && ch.member_count <= 1 && <AloneInChannel label={title} />}
          {!S.online.value && <div class="offline-banner" id="offlineBanner" role="status">Offline — messages you send are queued and will be sent automatically when you reconnect.</div>}
          <MessageList messages={r.messages} ctx={ctx} hasMore={r.hasMore} hasNewer={r.hasNewer} loading={r.loading} unreadMarker={r.unreadMarker} />
          <OutboxQueue ws={r.ws} room={r.room} />
          <Ephemerals ctx={ctx} room={S.roomName(r.room)} />
          {S.encryptionTurnedOff.value ? (
            <EncryptionOffNotice off={S.encryptionTurnedOff.value} />
          ) : encrypted && keyState === "waiting" ? (
            <p class="key-waiting muted" id="keyWaiting" role="status">Waiting for a member to share this room's key with this browser. It arrives when one of them has the room open. <DocLink section="end-to-end-encrypted-channels">Why?</DocLink></p>
          ) : (
            <Composer
              key={routePath({ view: "room", ws: r.ws, room: r.room })}
              draftKey={routePath({ view: "room", ws: r.ws, room: r.room })}
              onDraftChange={S.noteDraft}
              data={data}
              label={t("room.messagePlaceholder", { title })}
              placeholder={t("room.messagePlaceholder", { title })}
              onSend={(text, attachments) => S.send(text, { attachments })}
              onUpload={encrypted ? S.uploadEncrypted : S.upload}
              {...addEmoji()}
              extra={S.browserDevice.value ? (
                <label class="check small" title={`Sign messages with DBA device ${S.browserDevice.value.deviceId}`}>
                  <input type="checkbox" id="signPostsToggle" checked={S.signPosts.value} onChange={(e) => S.setSignPosts(e.currentTarget.checked)} /> Sign as device
                </label>
              ) : (
                <button type="button" class="link small" id="enableDeviceSigningBtn" onClick={() => void S.enableDeviceSigning()} title="Enroll this browser as an Ed25519 signing device">Enable signing</button>
              )}
              autoFocus
            />
          )}
        </>
      )}
    </div>
  );
}

/** Channel bookmarks strip below the room header (^chat-app-bookmarks-files). */
function BookmarksBar() {
  const list = S.bookmarks.value;
  const w = S.workspace.value;
  const ch = S.currentChannel.value;
  const [title, setTitle] = useState("");
  const [url, setUrl] = useState("");
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const canAdd = w && w.you.role !== "guest" && w.you.role !== "bot";
  const canRemove = (addedBy: string | null) =>
    !!w && (S.canAdmin.value || ch?.created_by === w.you.handle || addedBy === w.you.handle);
  if (!list.length && !canAdd) return null;
  return (
    <div class="bookmarks-bar" role="region" aria-label="Channel bookmarks">
      <ul class="bookmarks-list">
        {list.map((b) => {
          const internal = b.url.startsWith("/chat/");
          return (
            <li key={b.id} class="bookmark-chip">
              <a href={b.url} {...(internal ? {} : { target: "_blank", rel: "noopener noreferrer" })}>🔗 {b.title}</a>
              {canRemove(b.added_by) && (
                <button type="button" class="icon small" aria-label={`Remove bookmark ${b.title}`} title="Remove bookmark" onClick={() => void S.deleteBookmark(b.id)}>✕</button>
              )}
            </li>
          );
        })}
      </ul>
      {canAdd && (
        <details class="add-bookmark" ref={detailsRef}>
          <summary class="link small" id="addBookmarkBtn">+ Add bookmark</summary>
          <form class="jump-date-form" onSubmit={async (e) => {
            e.preventDefault();
            if (await S.addBookmark(title, url)) {
              setTitle("");
              setUrl("");
              if (detailsRef.current) detailsRef.current.open = false;
            }
          }}>
            <label for="bookmarkTitle" class="small">Title</label>
            <input id="bookmarkTitle" value={title} onInput={(e) => setTitle(e.currentTarget.value)} placeholder="Runbook" required maxLength={120} />
            <label for="bookmarkUrl" class="small">URL</label>
            <input id="bookmarkUrl" value={url} onInput={(e) => setUrl(e.currentTarget.value)} placeholder="https://…" required />
            <button type="submit" class="small">Add</button>
          </form>
        </details>
      )}
    </div>
  );
}

/** Files gallery for the open room (^chat-app-bookmarks-files). */
function FilesPanel() {
  const r = S.room.value;
  const [filter, setFilter] = useState<FileFilter>("all");
  if (!r) return null;
  const all = collectRoomFiles(r.messages);
  const shown = filterRoomFiles(all, filter);
  const tabs: [FileFilter, string][] = [["all", `All (${all.length})`], ["image", "Images"], ["video", "Video"], ["audio", "Audio"], ["file", "Documents"]];
  return (
    <div class="panel" role="region" aria-label="Channel files">
      <header class="room-head">
        <h2>Files</h2>
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button>
      </header>
      <div class="panel-body">
        <div class="seg" role="tablist" aria-label="Filter files by type">
          {tabs.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={filter === k} class={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{label}</button>
          ))}
        </div>
        {r.hasMore && (
          <p class="muted small">Showing files from loaded history. <button type="button" class="link small" onClick={() => void S.loadOlder()}>Load older messages</button> to scan further back.</p>
        )}
        {shown.length === 0 ? (
          <p class="muted">No matching files in loaded messages.</p>
        ) : (
          <ul class="files-grid" id="roomFilesGrid">
            {shown.map((entry) => {
              const href = routePath({ view: "room", ws: r.ws, room: r.room, id: entry.messageId });
              return (
                <li key={entry.key} class="file-gallery-card">
                  <AttachmentView a={entry.attachment} />
                  <div class="muted small file-meta">
                    <span>{entry.author}</span> · <a href={href} onClick={() => S.openPanel(null)}>{when(entry.time)}</a>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Jump to the first message on or after a chosen date (^chat-app-list). */
function JumpToDate() {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [date, setDate] = useState("");
  return (
    <details class="jump-date" ref={detailsRef}>
      <summary class="link small" id="jumpDateBtn" title="Jump to a date" aria-label="Jump to date">📅</summary>
      <form class="jump-date-form" onSubmit={async (e) => {
        e.preventDefault();
        if (!date) return;
        if (await S.jumpToDate(date) && detailsRef.current) detailsRef.current.open = false;
      }}>
        <label for="jumpDateInput" class="small">Jump to date</label>
        <div class="row">
          <input id="jumpDateInput" type="date" value={date} onInput={(e) => setDate(e.currentTarget.value)} required />
          <button type="submit" class="small">Go</button>
        </div>
      </form>
    </details>
  );
}

const LEVEL_LABELS: Record<ChatLevel, string> = { follow: "🔔 All activity", mute: "🔕 Mentions only", ignore: "🚫 Nothing" };

/** follow / mute / ignore for the open room (spec/chat.md §8.1). */
function LevelPicker() {
  const u = S.currentUnread.value;
  if (!u) return null;
  return (
    <select class="level small" id="roomLevel" aria-label="Notifications for this room" title="Notifications for this room" value={u.level}
      onChange={(e) => void S.setLevel(e.currentTarget.value as ChatLevel)}>
      {(Object.keys(LEVEL_LABELS) as ChatLevel[]).map((l) => <option key={l} value={l}>{LEVEL_LABELS[l]}</option>)}
    </select>
  );
}

const REMIND_CHOICES: [string, () => number][] = [
  ["In 20 minutes", () => 20 * 60],
  ["In 1 hour", () => 3600],
  ["In 3 hours", () => 3 * 3600],
  ["Tomorrow at 9:00", () => { const t = new Date(); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0); return Math.round((t.getTime() - Date.now()) / 1000); }],
  ["Next week", () => 7 * 86400],
];

function RemindMenu({ m }: { m: ChatMessage }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (root.current && !root.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
  return (
    <span class="picker-anchor" ref={root}>
      <button class="icon" title="Remind me about this" aria-label="Remind me about this" aria-expanded={open} onClick={() => setOpen(!open)}>⏰</button>
      {open && (
        <div class="menu" role="menu" aria-label="Remind me">
          {REMIND_CHOICES.map(([label, inS]) => <button key={label} role="menuitem" onClick={() => { setOpen(false); void S.remindAbout(m, inS()); }}>{label}</button>)}
        </div>
      )}
    </span>
  );
}

/**
 * Keyboard reading of a message list: the list is one Tab stop (the last message you were on, or
 * the newest); ↑/↓, Home and End move between messages, the focused message shows its actions
 * (Tab reaches them), and Escape goes back to the composer.
 */
function useMessageKeys(scroller: { current: HTMLDivElement | null }) {
  const current = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const arts = [...el.querySelectorAll<HTMLElement>("article.msg")];
    const on = arts.find((a) => a.dataset.id === current.current) ?? arts[arts.length - 1];
    for (const a of arts) a.tabIndex = a === on ? 0 : -1;
  });
  const onFocusIn = (e: FocusEvent) => {
    const art = (e.target as HTMLElement).closest<HTMLElement>("article.msg");
    if (!art || !scroller.current) return;
    current.current = art.dataset.id ?? null;
    for (const a of scroller.current.querySelectorAll<HTMLElement>("article.msg")) a.tabIndex = a === art ? 0 : -1;
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest("textarea, input, select, [contenteditable=true], .picker, [role=menu]")) return;
    const art = t.closest<HTMLElement>("article.msg");
    if (!art || !scroller.current) return;
    if (e.key === "Escape") {
      e.preventDefault();
      scroller.current.closest(".main, .thread")?.querySelector<HTMLElement>(".composer .cm-content")?.focus();
      return;
    }
    const arts = [...scroller.current.querySelectorAll<HTMLElement>("article.msg")];
    const i = arts.indexOf(art);
    const to = e.key === "ArrowUp" ? arts[i - 1] : e.key === "ArrowDown" ? arts[i + 1] : e.key === "Home" ? arts[0] : e.key === "End" ? arts[arts.length - 1] : undefined;
    if (!to && !["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    if (to) { to.focus(); to.scrollIntoView({ block: "nearest" }); }
  };
  return { onKeyDown, onFocusIn };
}

function MessageList(props: { messages: ChatMessage[]; ctx: RenderContext; hasMore: boolean; hasNewer: boolean; loading: boolean; unreadMarker: string | null }) {
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastHighlight = useRef<string | null>(null);
  const heights = useRef(new Map<number, number>());
  const [scrollState, setScrollState] = useState({ top: 0, height: 600 });
  const hl = S.highlight.value;
  const keys = useMessageKeys(scroller);
  const newMsgIdx = findNewMessagesIndex(props.messages, props.unreadMarker);
  const pinIndex = hl ? props.messages.findIndex((m) => m.id === hl) : -1;
  const win = computeVirtualWindow(props.messages.length, scrollState.top, scrollState.height, heights.current, { pinIndex });

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Record measured heights for rendered rows to keep virtualized scrolling accurate.
    for (const row of el.querySelectorAll<HTMLElement>("[data-row-idx]")) {
      const idx = Number(row.dataset.rowIdx);
      const h = row.getBoundingClientRect().height;
      if (Number.isFinite(idx) && h > 0) heights.current.set(idx, h);
    }
    if (hl && hl !== lastHighlight.current) {
      const target = el.querySelector<HTMLElement>(`[data-id="${hl}"]`);
      if (target) {
        target.scrollIntoView({ block: "center" });
        lastHighlight.current = hl;
        return;
      }
    }
    if (!hl && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [props.messages, hl, win.start, win.end]);

  const onScroll = () => {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (props.messages.length > 80) {
      setScrollState({ top: el.scrollTop, height: el.clientHeight || 600 });
    }
  };

  const slice = props.messages.slice(win.start, win.end);
  const deferCutoff = Math.max(0, props.messages.length - 20);

  return (
    <div class="messages" ref={scroller} onScroll={onScroll} role="log" aria-live="polite" aria-label="Messages" {...keys}>
      {props.hasMore && <div class="more"><button class="link" onClick={() => void S.loadOlder()}>Load older messages</button></div>}
      {props.loading && <div class="center muted">Loading…</div>}
      {!props.loading && !props.messages.length && <div class="center muted">No messages yet. Say hello!</div>}
      {win.topPad > 0 && <div class="vpad" style={{ height: `${win.topPad}px` }} aria-hidden="true" />}
      {slice.map((m, offset) => {
        const i = win.start + offset;
        const prev = props.messages[i - 1];
        const newDay = !prev || dayOf(prev.time) !== dayOf(m.time);
        const isUnreadStart = i === newMsgIdx;
        // Apply content-visibility: auto only to older items outside the initial fold viewport.
        const deferred = i < deferCutoff && m.id !== hl;
        return (
          <div key={m.id} data-row-idx={i} class={deferred ? "msg-deferred" : undefined}>
            {newDay && <div class="day"><span>{new Date(m.time * 1000).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</span></div>}
            {isUnreadStart && <div class="new-messages-line" id="newMessagesLine" role="separator" aria-label="New messages"><span>New messages</span></div>}
            <Message m={m} ctx={props.ctx} compact={!newDay && !isUnreadStart && groupsWith(prev, m)} />
          </div>
        );
      })}
      {win.bottomPad > 0 && <div class="vpad" style={{ height: `${win.bottomPad}px` }} aria-hidden="true" />}
      {props.hasNewer && <div class="more"><button class="link" onClick={S.jumpToLatest}>Jump to the latest messages</button></div>}
    </div>
  );
}

/** Offline outbox entries waiting to be sent for the current room or thread (^chat-app-offline-push). */
function OutboxQueue({ ws, room, thread }: { ws: string; room: Parameters<typeof outboxForRoom>[2]; thread?: string }) {
  const list = outboxForRoom(S.outbox.value, ws, room, thread);
  if (!list.length) return null;
  return (
    <div class="outbox-queue" role="region" aria-label="Queued offline messages">
      {list.map((item) => (
        <div key={item.id} class="outbox-item">
          <div class="outbox-body">
            <span class="small muted">{item.lastError ? `Failed to send (${item.lastError})` : S.online.value ? "Queued to send…" : "Queued offline"}</span>
            <div>{item.text || "(attachment)"}</div>
          </div>
          <div class="row-actions">
            <button type="button" class="secondary small" disabled={S.flushingOutbox.value || !S.online.value} onClick={() => void S.flushOutbox()}>Retry</button>
            <button type="button" class="secondary small" aria-label="Discard queued message" onClick={() => S.discardOutboxItem(item.id)}>Discard</button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** What only you see here: commands' output and handlers' ephemeral answers (spec/chat.md §3.5). */
function Ephemerals({ ctx, room, thread }: { ctx: RenderContext; room: string; thread?: string }) {
  const ws = S.workspace.value?.ws;
  const list = S.ephemerals.value.filter((e) => e.ws === ws && e.room === room && (e.thread ?? null) === (thread ?? null));
  if (!list.length) return null;
  return (
    <div class="ephemerals" role="region" aria-live="polite" aria-label="Only visible to you">
      {list.map((e) => (
        <div key={e.key} class={`ephemeral${e.error ? " error" : ""}`} data-key={e.key}>
          <div class="ephemeral-head">
            <span class="muted small">👁 Only visible to you · <b>{e.title}</b></span>
            <span class="spacer" />
            <button class="icon small" aria-label="Dismiss" title="Dismiss" onClick={() => S.dismissEphemeral(e.key)}>✕</button>
          </div>
          <MessageBody text={e.text} contentType={e.contentType} ctx={ctx} />
        </div>
      ))}
    </div>
  );
}

function Message({ m, ctx, compact, inThread }: { m: ChatMessage; ctx: RenderContext; compact: boolean; inThread?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [picking, setPicking] = useState(false);
  const adder = addEmoji().onAddEmoji;
  const me = S.me.value!;
  const mine = !!m.from?.account && m.from.account === me.id;
  const deleted = !!m.deleted_at;
  const time = new Date(m.time * 1000);
  const link = S.messageLink(m);
  const isRoot = !m.thread;
  const highlighted = S.highlight.value === m.id;

  return (
    <article class={`msg${compact ? " compact" : ""}${highlighted ? " highlight" : ""}${deleted ? " deleted" : ""}${m.kind === "system" ? " system" : ""}`} data-id={m.id} aria-label={`${authorName(m)} at ${time.toLocaleTimeString()}`}>
      {!compact && <div class="avatar" aria-hidden="true">{authorName(m).replace(/^@/, "").slice(0, 1).toUpperCase()}</div>}
      <div class="msg-main">
        {!compact && (
          <div class="msg-head">
            <span class="author">{authorName(m)}</span>
            {m.from?.kind && m.from.kind !== "human" && <span class="badge">{m.from.kind === "agent" ? "AI" : "bot"}</span>}
            {m.from?.handle && m.from.name && <span class="muted small">@{m.from.handle}</span>}
            <a class="time muted small" href={new URL(link).pathname + new URL(link).search} title={time.toLocaleString()}>{time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</a>
            {m.broadcast && !inThread && <span class="muted small">replied to a thread</span>}
            {m.archived && <span class="badge archived" title="Past the channel's retention: kept in the archive. It can be deleted, not edited or reacted to.">archived</span>}
          </div>
        )}
        {deleted ? (
          <div class="body muted"><em>This message was deleted.</em></div>
        ) : editing ? (
          <form class="edit" onSubmit={async (e) => { e.preventDefault(); if (await S.edit(m.id, draft)) setEditing(false); }}>
            <textarea aria-label="Edit message" value={draft} onInput={(e) => setDraft(e.currentTarget.value)} rows={3}
              onKeyDown={(e) => { if (e.key === "Escape") setEditing(false); if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
            <div class="row-actions"><button type="submit" class="small">Save</button><button type="button" class="secondary small" onClick={() => setEditing(false)}>Cancel</button></div>
          </form>
        ) : (
          <>
            {m.title && <div class="title">{m.title}</div>}
            {m.enc ? <div class="body muted"><em>{(m as S.Shown).undecryptable ? "Encrypted message: this device wasn't given its key." : "Encrypted message"}</em></div> : m.message ? <MessageBody text={m.message} contentType={m.content_type} ctx={ctx} /> : null}
            {Array.isArray(m.attachments) && m.attachments.length > 0 && <Attachments list={m.attachments as PreparedAttachment[]} />}
            {/* Previews are fetched by the relay: never for what was end-to-end encrypted. */}
            {m.message && m.content_type !== "text/plain" && !m.enc && !(m as S.Shown).e2ee && !m.deny?.includes("link_unfurl") && <LinkPreview text={m.message} />}
            {m.edited_at && <span class="muted small edited" title={new Date(m.edited_at * 1000).toLocaleString()}>(edited)</span>}
          </>
        )}
        {m.pinned_at && <div class="pinned small">📌 Pinned</div>}
        {!deleted && m.reactions.length > 0 && (
          <div class="reactions">
            {m.reactions.map((x) => (
              <button key={x.emoji} class={`reaction${x.accounts.includes(me.id) ? " mine" : ""}`} disabled={m.archived} onClick={() => void S.toggleReaction(m, x.emoji)} title={`${x.count} reacted with ${x.emoji}`} aria-pressed={x.accounts.includes(me.id)}>
                <Emoji code={x.emoji} custom={ctx.emoji} /> <span>{x.count}</span>
              </button>
            ))}
          </div>
        )}
        {isRoot && !inThread && m.reply_count > 0 && (
          <button class="thread-link" onClick={() => S.showThread(m.id)}>
            {m.reply_count} {m.reply_count === 1 ? "reply" : "replies"}
            {m.last_reply_at && <span class="muted"> · last {new Date(m.last_reply_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>}
          </button>
        )}
      </div>
      {!deleted && !editing && m.kind !== "system" && (
        <div class="actions" role="toolbar" aria-label="Message actions">
          {!m.archived && QUICK_REACTIONS.slice(0, 3).map((code) => {
            const v = emojiView(code);
            const label = v.kind === "text" ? v.text : code;
            return <button key={code} class="icon" title={`React with ${label} ${code}`} aria-label={`React with ${label}`} onClick={() => void S.toggleReaction(m, code)}>{label}</button>;
          })}
          {!m.archived && <span class="picker-anchor">
            <button class="icon" title="Add reaction" aria-label="Add reaction" aria-expanded={picking} onClick={() => setPicking(!picking)}>☺︎+</button>
            {picking && <EmojiPicker label="Add reaction" custom={ctx.emoji} onPick={(c) => void S.toggleReaction(m, `:${c.name}:`)} onClose={() => setPicking(false)} {...(adder ? { onAdd: adder } : {})} />}
          </span>}
          {isRoot && !inThread && <button class="icon" title="Reply in thread" aria-label="Reply in thread" onClick={() => S.showThread(m.id)}>💬</button>}
          <button class="icon" title="Save for later" aria-label="Save for later" onClick={() => void S.saveForLater(m)}>🔖</button>
          <RemindMenu m={m} />
          <button class="icon" title="Copy link" aria-label="Copy link" onClick={() => void S.copyLink(m)}>🔗</button>
          {!m.archived && <button class="icon" title={m.pinned_at ? "Unpin" : "Pin"} aria-label={m.pinned_at ? "Unpin" : "Pin"} onClick={() => void S.togglePin(m)}>📌</button>}
          {mine && m.message !== undefined && !m.enc && !m.archived && <button class="icon" title="Edit" aria-label="Edit" onClick={() => { setDraft(m.message ?? ""); setEditing(true); }}>✏️</button>}
          {(mine || S.canAdmin.value) && (
            <button class="icon" title="Delete" aria-label="Delete" onClick={() => { if (confirm("Delete this message? Copies already sent by email, SMS or push can't be recalled.")) void S.remove(m.id); }}>🗑️</button>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * A message's files. Only files on this relay are shown inline (images as thumbnails, audio and
 * video in players that never autoplay); anything else is a link (`external_images` deny).
 */
function Attachments({ list }: { list: PreparedAttachment[] }) {
  return (
    <ul class="attachments">
      {list.map((a, i) => <li key={i} class={`att att-${relayFile(a.url, location.origin) ? kindOf(a.type) : "file"}`}><AttachmentView a={a} /></li>)}
    </ul>
  );
}

function AttachmentView({ a }: { a: PreparedAttachment }) {
  const [decryptedUrl, setDecryptedUrl] = useState<string | null | undefined>(a.enc ? undefined : null);
  useEffect(() => {
    if (!a.enc) { setDecryptedUrl(null); return; }
    let live = true;
    setDecryptedUrl(undefined);
    void S.decryptAttachmentUrl(a).then((url) => { if (live) setDecryptedUrl(url); });
    return () => { live = false; };
  }, [a.url, a.enc?.sha256]);

  const name = a.enc?.name ?? a.name ?? "attachment";
  const type = a.enc?.type ?? a.type;
  const size = a.enc?.size ?? a.size;
  if (!a.url) return <span>📎 {name}</span>;
  if (a.enc) {
    if (decryptedUrl === undefined) return <span class="muted small">🔐 Decrypting {name}…</span>;
    if (decryptedUrl === null) return <span class="muted small">🔐 {name} (could not decrypt or verify file)</span>;
  }
  const src = a.enc ? decryptedUrl! : a.url;
  const local = !!a.enc || relayFile(a.url, location.origin);
  const kind = local ? kindOf(type) : "file";
  const dims = a.width && a.height ? { width: a.width, height: a.height } : {};
  const meta = [formatSize(size), a.duration !== undefined ? formatDuration(a.duration) : ""].filter(Boolean).join(" · ");
  const caption = <div class="att-caption small"><a href={src} target="_blank" rel="noopener noreferrer" download={name}>{name}</a>{meta && <span class="muted"> · {meta}</span>}</div>;
  if (kind === "image") {
    return (
      <a href={src} target="_blank" rel="noopener noreferrer" download={a.enc ? name : undefined} title={name}>
        <img src={a.enc ? src : thumbUrl(a.url, 640)} alt={name} loading="lazy" {...dims} style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
      </a>
    );
  }
  if (kind === "video") {
    const poster = !a.enc && a.poster && relayFile(a.poster, location.origin) ? thumbUrl(a.poster, 640) : undefined;
    return (
      <figure>
        <video controls preload="metadata" playsInline src={src} {...(poster ? { poster } : {})} {...dims} aria-label={name}
          style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
        {caption}
      </figure>
    );
  }
  if (kind === "audio") return <figure><audio controls preload="metadata" src={src} aria-label={name} />{caption}</figure>;
  return <a class="file-card" href={src} target="_blank" rel="noopener noreferrer" download={local ? name : undefined}>{a.enc ? "🔐" : "📎"} <span>{name}</span>{size !== undefined && <span class="muted small"> {formatSize(size)}</span>}</a>;
}

/** A link preview, when the relay offers them (no external images: title and text only). */
function LinkPreview({ text }: { text: string }) {
  const url = firstLink(text, location.origin);
  const [p, setP] = useState<ChatPreview | null>(null);
  useEffect(() => {
    setP(null);
    if (!url) return;
    let live = true;
    void S.linkPreview(url).then((r) => { if (live) setP(r); });
    return () => { live = false; };
  }, [url]);
  if (!p) return null;
  return (
    <a class="preview" href={p.url} target="_blank" rel="noopener noreferrer nofollow">
      {p.site_name && <div class="muted small">{p.site_name}</div>}
      <div class="preview-title">{p.title}</div>
      {p.description && <div class="small">{p.description}</div>}
    </a>
  );
}

// ---------- thread ----------

function ThreadPane() {
  const t = S.thread.value!;
  const ctx = useRenderContext();
  const data = useComposerData();
  const [broadcast, setBroadcast] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const root = t.messages.find((m) => m.id === t.root);
  const replies = t.messages.filter((m) => m.id !== t.root);
  const hl = S.highlight.value;
  const channel = S.room.value && "channel" in S.room.value.room ? S.room.value.room.channel : null;
  const keys = useMessageKeys(scroller);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const target = hl ? el.querySelector<HTMLElement>(`[data-id="${hl}"]`) : null;
    if (target) target.scrollIntoView({ block: "center" });
    else el.scrollTop = el.scrollHeight;
  }, [t.messages.length, hl]);

  if (!ctx) return null;
  return (
    <aside class="thread" aria-label="Thread">
      <header class="room-head">
        <h2>Thread</h2>
        {channel && <span class="muted small">#{channel}</span>}
        <span class="spacer" />
        {S.threadFollowing.value !== null && (
          <button class="secondary small" id="followThread" aria-pressed={S.threadFollowing.value} onClick={() => void S.toggleThreadFollow()}
            title={S.threadFollowing.value ? "You're notified of replies here" : "Get notified of replies here"}>
            {S.threadFollowing.value ? "Following" : "Follow"}
          </button>
        )}
        <button class="icon" aria-label="Close thread" title="Close thread" onClick={S.closeThread}>✕</button>
      </header>
      <div class="messages" ref={scroller} role="log" aria-live="polite" aria-label="Thread messages" {...keys}>
        {root ? <Message m={root} ctx={ctx} compact={false} inThread /> : t.loading ? <div class="center muted">Loading…</div> : <div class="center muted">This thread is gone.</div>}
        <div class="replies-count muted small">{replies.length} {replies.length === 1 ? "reply" : "replies"}</div>
        {replies.map((m, i) => <Message key={m.id} m={m} ctx={ctx} compact={groupsWith(replies[i - 1], m)} inThread />)}
      </div>
      {S.room.value && <OutboxQueue ws={S.room.value.ws} room={S.room.value.room} thread={t.root} />}
      {S.room.value && <Ephemerals ctx={ctx} room={S.roomName(S.room.value.room)} thread={t.root} />}
      {root && !root.deleted_at && (
        <Composer
          key={t.root}
          draftKey={S.room.value ? `${routePath({ view: "room", ws: S.room.value.ws, room: S.room.value.room })}#${t.root}` : t.root}
          onDraftChange={S.noteDraft}
          data={data}
          label="Reply in thread"
          placeholder="Reply…"
          autoFocus
          onSend={async (text, attachments) => S.send(text, { thread: t.root, broadcast, attachments })}
          onUpload={S.room.value && S.isEncrypted(S.room.value.room) ? S.uploadEncrypted : S.upload}
          {...addEmoji()}
          extra={channel ? <label class="check small"><input type="checkbox" checked={broadcast} onChange={(e) => setBroadcast(e.currentTarget.checked)} /> Also send to #{channel}</label> : null}
        />
      )}
    </aside>
  );
}

// ---------- reminders and notification settings ----------

const when = (t: number) => new Date(t * 1000).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function LaterPanel() {
  const list = S.laterItems.value;
  const open = list.filter((x) => x.status === "open");
  const done = list.filter((x) => x.status === "done");
  const row = (item: (typeof list)[number]) => {
    const link = S.reminderLink(item);
    return (
      <li key={item.id} class="reminder">
        <div>
          {link ? <a href={link}>{item.text || `Message in ${item.room.startsWith("c_") ? `#${item.room.slice(2)}` : "DM"}`}</a> : <span>{item.text || item.message_id}</span>}
          <div class="muted small">Saved {when(item.created_at)}</div>
        </div>
        <div class="row-actions">
          <button class="secondary small" onClick={() => void S.setLaterStatus(item.id, item.status === "open" ? "done" : "open")}>
            {item.status === "open" ? "Mark done" : "Reopen"}
          </button>
          <button class="secondary small" aria-label={`Remove saved item: ${item.text || item.message_id}`} onClick={() => void S.deleteLaterItem(item.id)}>Remove</button>
        </div>
      </li>
    );
  };
  return (
    <div class="panel" role="region" aria-label="Saved for later">
      <header class="room-head"><h2>Later</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
        <p class="muted small">Use 🔖 on any message to save it here across devices.</p>
        <h3>In progress</h3>
        {open.length ? <ul class="reminders" id="laterOpen">{open.map(row)}</ul> : <p class="muted">Nothing saved.</p>}
        {done.length > 0 && (<><h3>Completed</h3><ul class="reminders" id="laterDone">{done.map(row)}</ul></>)}
      </div>
    </div>
  );
}

function RemindersPanel() {
  const list = S.reminders.value;
  const pending = list.filter((r) => r.state === "pending");
  const fired = list.filter((r) => r.state === "fired").reverse();
  const cal = S.calendarUrl();
  const row = (r: (typeof list)[number]) => {
    const link = S.reminderLink(r);
    return (
      <li key={r.id} class="reminder">
        <div>
          {link ? <a href={link}>{r.text}</a> : <span>{r.text}</span>}
          <div class="muted small">{r.state === "fired" ? `Reminded ${when(r.fired_at ?? r.at)}` : when(r.at)}</div>
        </div>
        <div class="row-actions">
          <button class="secondary small" onClick={() => void S.snoozeReminder(r.id, 3600)}>{r.state === "fired" ? "Again in 1 h" : "+1 h"}</button>
          <button class="secondary small" aria-label={`Delete reminder: ${r.text}`} onClick={() => void S.deleteReminder(r.id)}>Delete</button>
        </div>
      </li>
    );
  };
  return (
    <div class="panel" role="region" aria-label="Reminders">
      <header class="room-head"><h2>Reminders</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
        <p class="muted small">Use ⏰ on a message to be reminded about it. Reminders arrive in your notifications (and wherever you route them).</p>
        <h3>Upcoming</h3>
        {pending.length ? <ul class="reminders" id="pendingReminders">{pending.map(row)}</ul> : <p class="muted">Nothing scheduled.</p>}
        {fired.length > 0 && (<><h3>Done</h3><ul class="reminders">{fired.map(row)}</ul></>)}
        {cal && (
          <details class="small">
            <summary>Add to a calendar app</summary>
            <p class="muted">Subscribe to this feed. It contains your sign-in token: don't share it.</p>
            <code class="wrap">{cal}</code>
          </details>
        )}
      </div>
    </div>
  );
}

const DELAYS: [number, string][] = [[0, "right away"], [60, "after 1 minute unread"], [300, "after 5 minutes unread"], [900, "after 15 minutes unread"], [3600, "after 1 hour unread"]];
const PRIORITIES: [number | "", string][] = [["", "everything"], [4, "mentions, DMs and reminders"], [5, "urgent only"]];

function NotificationsPanel() {
  const [data, setData] = useState<Awaited<ReturnType<typeof S.loadRouting>> | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushStatus, setPushStatus] = useState<string | null>(null);
  const [ep, setEp] = useState("");
  const [delay, setDelay] = useState(300);
  const [minp, setMinp] = useState<number | "">(4);
  const reload = () => S.loadRouting().then(setData).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => { void reload(); }, [S.inboxTopic.value]);
  const kindLabel = (k: string) => ({ sms: "SMS", voice: "Voice call", webpush: "Browser push", email: "Email", whatsapp: "WhatsApp", topic: "Forward to topic" } as Record<string, string>)[k] ?? k;
  const routed = new Set(data?.routes.map((r) => r.endpoint_id));
  const usable = data?.endpoints.filter((e) => e.verified && !routed.has(e.id)) ?? [];
  const webpushRoute = data?.routes.find((r) => data.endpoints.find((e) => e.id === r.endpoint_id)?.kind === "webpush") ?? null;
  // SMS, calls and WhatsApp from chat need mechanism paid_escalation (workspace-wide here).
  const paid = S.wsPolicy.value?.mechanisms.find((m) => m.id === "paid_escalation");
  const phone = (k: string) => k === "sms" || k === "voice" || k === "whatsapp";
  const togglePush = async () => {
    setPushBusy(true);
    setPushStatus(null);
    try {
      if (webpushRoute) {
        if (await S.disableBrowserPush(webpushRoute.id)) {
          setPushStatus("Browser push turned off for this device.");
          void reload();
        }
      } else {
        const res = await S.enableBrowserPush();
        setPushStatus(res.message);
        if (res.ok) void reload();
      }
    } finally {
      setPushBusy(false);
    }
  };
  return (
    <div class="panel" role="region" aria-label="Notification settings">
      <header class="room-head"><h2>Notifications</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
        <p class="muted small">
          Mentions, DMs, replies in threads you follow and reminders go to your inbox{S.inboxTopic.value && <> (<code>{S.inboxTopic.value}</code>)</>}.
          Send them on to your phone or browser: reading a message here stops anything still waiting.
          SMS and calls are paid from your own balance.
        </p>
        <div class="card push-card">
          <h3>Browser push on this device</h3>
          <p class="small">Status: <b>{webpushRoute ? "Enabled" : "Off"}</b> — get desktop or mobile notifications for mentions, DMs, and reminders without leaving the app.</p>
          <p>
            <button type="button" class={webpushRoute ? "secondary small" : "small"} id="browserPushToggle" disabled={pushBusy} onClick={() => void togglePush()}>
              {pushBusy ? "Working…" : webpushRoute ? "Turn off browser push" : "Turn on browser push"}
            </button>
          </p>
          {pushStatus && <p class="small muted" role="status">{pushStatus}</p>}
        </div>
        {paid && <PaidEscalation m={paid} />}
        {error ? <p class="error small">{error}. Endpoints are managed with a console session or an admin token: <a href="/console/">open the console</a>.</p> : data === undefined ? <p class="muted">Loading…</p> : (
          <>
            <h3>Routed to</h3>
            {data!.routes.length ? (
              <ul class="routes" id="inboxRoutes">
                {data!.routes.map((r) => {
                  const e = data!.endpoints.find((x) => x.id === r.endpoint_id);
                  return (
                    <li key={r.id}>
                      <span>{e ? `${kindLabel(e.kind)} ${e.address}` : r.endpoint_id}</span>
                      {e && phone(e.kind) && paid && !paid.applies && <span class="warn small" title={paid.reason}> · paused by policy</span>}
                      <span class="muted small"> · {DELAYS.find(([d]) => d === r.after_s)?.[1] ?? `after ${r.after_s} s unread`} · {PRIORITIES.find(([p]) => p === (r.min_priority ?? ""))?.[1] ?? `priority ≥ ${r.min_priority}`}</span>
                      <button class="link small" onClick={async () => { if (await S.unrouteInbox(r.id)) void reload(); }}>Remove</button>
                    </li>
                  );
                })}
              </ul>
            ) : <p class="muted">Nowhere yet: you see notifications only while this app is open.</p>}
            {usable.length > 0 ? (
              <form class="route-form" onSubmit={async (e) => { e.preventDefault(); if (ep && (await S.routeInbox(ep, delay, minp === "" ? null : minp))) { setEp(""); void reload(); } }}>
                <label for="routeEndpoint">Also send to</label>
                <select id="routeEndpoint" value={ep} onChange={(e) => setEp(e.currentTarget.value)} required>
                  <option value="">Choose…</option>
                  {usable.map((e) => <option key={e.id} value={e.id}>{kindLabel(e.kind)} {e.address}{phone(e.kind) && paid && !paid.applies ? " (needs paid escalation)" : ""}</option>)}
                </select>
                <label for="routeDelay">When</label>
                <select id="routeDelay" value={String(delay)} onChange={(e) => setDelay(Number(e.currentTarget.value))}>
                  {DELAYS.map(([d, l]) => <option key={d} value={String(d)}>{l}</option>)}
                </select>
                <label for="routePriority">For</label>
                <select id="routePriority" value={String(minp)} onChange={(e) => setMinp(e.currentTarget.value === "" ? "" : Number(e.currentTarget.value))}>
                  {PRIORITIES.map(([p, l]) => <option key={l} value={String(p)}>{l}</option>)}
                </select>
                <button type="submit" class="small" id="routeAdd">Add</button>
              </form>
            ) : <p class="muted small">Add and verify a phone number, email or browser push endpoint in the <a href="/console/">console</a> to route notifications to it.</p>}
          </>
        )}
      </div>
    </div>
  );
}

// ---------- policies (spec/chat.md §6) ----------

/** Asks to accept opt-in mechanisms before joining (the relay answered consent_required). */
function OptInPrompt({ where, onAccept }: { where: string; onAccept: (ids: string[]) => void }) {
  const p = S.pendingOptIns.value;
  if (!p) return null;
  return (
    <div class="optins" id="optInPrompt" role="group" aria-label={`Opt-ins for ${where}`}>
      <p class="small">Joining {where} means accepting:</p>
      <ul>
        {p.list.map((o) => (
          <li key={o.id}><b>{o.title}</b> <code class="small">{o.id}</code><div class="muted small">{o.description} Risk: {o.risk}{o.consent === "unanimous" ? " It applies once every member accepts." : ""}</div></li>
        ))}
      </ul>
      <button type="button" id="acceptOptIns" onClick={() => onAccept(p.list.map((o) => o.id))}>Accept and join</button>
      <button type="button" class="link small" onClick={() => { S.pendingOptIns.value = null; }}>Cancel</button>
    </div>
  );
}

/** Why SMS, calls and WhatsApp do or don't get chat notifications, and the consent button. */
function PaidEscalation({ m }: { m: ChatMechanismView }) {
  const e = m.effective;
  if (m.applies) {
    return (
      <p class="small ok" id="paidStatus">
        SMS, calls and WhatsApp get your chat notifications{e.consent_scope ? <> (you accepted this; <button class="link small" onClick={() => void S.withdrawMechanism(m.id, null)}>withdraw</button>)</> : null}.
      </p>
    );
  }
  return (
    <div class="notice small" id="paidStatus">
      <p><b>SMS, calls and WhatsApp won't get chat notifications.</b> {m.reason}.</p>
      {e.consent_scope === "workspace" && !m.accepted && (
        <p>Risk: {m.risk} <button class="small" id="acceptPaid" onClick={() => void S.acceptMechanisms([m.id], null)}>Allow paid escalation for me</button></p>
      )}
      {!e.enabled && !e.locked && S.canAdmin.value && <p class="muted">As an admin you can allow it for the workspace under <button class="link small" onClick={() => S.openPanel("policy")}>🛡 Policy</button>; members then opt in.</p>}
    </div>
  );
}

const STATE_LABEL: Record<string, string> = { forbid: "forbidden", deny: "off", allow: "on", inherit: "inherit" };
const LAYER_LABEL: Record<string, string> = { operator: "the relay", workspace: "the workspace", channel: "this channel", message: "the message" };

/** Search by meaning: everyone sees whether it's on; only the owner can change it. */
function SemanticSetting() {
  const w = S.workspace.value;
  if (!w) return null;
  const on = !!w.semantic_search;
  return (
    <div class="card" id="semanticSetting">
      <label><input type="checkbox" id="semanticToggle" checked={on} disabled={w.you.role !== "owner" || S.semanticBusy.value}
        onChange={(e) => { const want = e.currentTarget.checked; e.currentTarget.checked = on; void S.setSemanticSearch(want); }} /> Search by meaning</label>
      <p class="muted small">
        Finds messages about the same thing in different words. While it's on, messages outside end-to-end encrypted rooms go to a
        model run by Cloudflare, which hosts this relay. The workspace's owner pays for each message and search. {w.you.role !== "owner" && "Only the owner can change this. "}
        <DocLink section="search-and-export">More</DocLink>
      </p>
    </div>
  );
}

function PolicyPanel() {
  const channel = S.room.value && "channel" in S.room.value.room && S.currentChannel.value?.member ? S.room.value.room.channel : null;
  const [scope, setScope] = useState<"workspace" | "channel">(channel ? "channel" : "workspace");
  const [all, setAll] = useState(false);
  const which = scope === "channel" && channel ? "channel" : "workspace";
  const p: ChatPolicy | null = which === "channel" ? S.roomPolicy.value : S.wsPolicy.value;
  const ch = which === "channel" ? channel : null;
  return (
    <div class="panel" role="region" aria-label="Policy">
      <header class="room-head">
        <h2>Policy</h2>
        {channel && (
          <div class="seg" role="tablist">
            <button role="tab" aria-selected={which === "channel"} class={which === "channel" ? "on" : ""} onClick={() => setScope("channel")}>#{channel}</button>
            <button role="tab" aria-selected={which === "workspace"} class={which === "workspace" ? "on" : ""} onClick={() => setScope("workspace")}>Workspace</button>
          </div>
        )}
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button>
      </header>
      <div class="panel-body">
        <p class="muted small">
          Features with abuse or cost risk are mechanisms. The relay, the workspace and each channel set them: <b>forbidden</b> (no
          lower layer can turn it on), <b>off</b> (a lower layer may turn it on, with members' consent) or <b>on</b>. The relay
          enforces them for every app, bot and API.
        </p>
        {which === "workspace" && <SemanticSetting />}
        {!p ? <p class="muted">Loading…</p> : (
          <>
            <label class="small"><input type="checkbox" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} /> Show every mechanism</label>
            <ul class="mechanisms" id="mechanisms">
              {p.mechanisms.filter((m) => all || m.operator || m.workspace || m.channel || m.effective.consent_scope || !m.effective.enabled).map((m) => (
                <MechanismRow key={m.id} m={m} canEdit={p.can_edit} channel={ch} />
              ))}
            </ul>
            {S.policyAudit.value && S.policyAudit.value.length > 0 && (
              <>
                <h3>Recent changes</h3>
                <ul class="audit small" id="policyAudit">
                  {S.policyAudit.value.slice(0, 20).map((e) => (
                    <li key={e.id}>
                      <span class="muted">{new Date(e.time).toLocaleString()}</span> @{e.actor_handle ?? "?"} {e.scope === "workspace" ? "" : `in #${e.scope.slice(2)} `}
                      {e.action === "policy.set" ? <>set <code>{e.mechanism}</code> to {STATE_LABEL[(e.detail as { to?: string })?.to ?? ""] ?? (e.detail as { to?: string })?.to}</> : <>{e.action === "consent.accept" ? "accepted" : "withdrew"} <code>{e.mechanism}</code></>}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function MechanismRow({ m, canEdit, channel }: { m: ChatMechanismView; canEdit: boolean; channel: string | null }) {
  const e = m.effective;
  const here = channel ? "channel" : "workspace";
  const mine = (channel ? m.channel : m.workspace) ?? "inherit";
  // A layer can't raise what a layer above forbids.
  const lockedAbove = e.locked && e.decided_by !== here;
  const status = e.locked ? "Forbidden" : !e.enabled ? "Off" : e.consent_scope ? `Opt-in · ${m.accepted_count}/${m.of} accepted` : "On";
  const askHere = e.consent_scope === here;
  return (
    <li class={`mech${m.applies ? " applies" : ""}`} data-mech={m.id}>
      <div class="mech-head">
        <b>{m.title}</b> <code class="small">{m.id}</code>
        <span class={`chip ${e.locked ? "forbid" : e.enabled ? (e.consent_scope ? "opt" : "on") : "off"}`}>{status}</span>
      </div>
      <div class="muted small">{m.description} Risk: {m.risk}</div>
      <div class="small">
        {m.applies ? "Applies to you here." : <span class="warn">{m.reason}.</span>} <span class="muted">Decided by {LAYER_LABEL[e.decided_by]}{e.ignored.length ? `; ignored below: ${e.ignored.join(", ")}` : ""}.</span>
      </div>
      <div class="mech-actions">
        {askHere && (m.accepted
          ? <button class="link small" data-withdraw={m.id} onClick={() => void S.withdrawMechanism(m.id, channel)}>Withdraw my consent</button>
          : <button class="small" data-accept={m.id} onClick={() => void S.acceptMechanisms([m.id], channel)}>Accept</button>)}
        {canEdit && (
          <label class="small">
            {channel ? "This channel:" : "Workspace:"}{" "}
            <select data-set={m.id} value={mine} disabled={lockedAbove} title={lockedAbove ? `Forbidden by ${LAYER_LABEL[e.decided_by]}: no lower layer can turn it on` : undefined}
              onChange={(ev) => void S.setMechanism(m.id, ev.currentTarget.value as MechanismState, channel)}>
              {(["inherit", "allow", "deny", "forbid"] as const).map((st) => <option key={st} value={st}>{st === "inherit" ? "inherit" : st === "allow" ? "on (allow)" : st === "deny" ? "off (deny)" : "forbid"}</option>)}
            </select>
          </label>
        )}
      </div>
    </li>
  );
}

const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => S.say("Copied"), () => {}); };

/** Feeds of the open room, thread or your inbox, and the open channel's webhooks (spec/chat.md §9). */
function IntegrationsPanel() {
  const w = S.workspace.value!;
  const r = S.room.value;
  const isChannel = !!r && "channel" in r.room;
  const channel = isChannel && S.currentChannel.value?.member ? (r!.room as { channel: string }).channel : null;
  const roomLabel = r ? ("channel" in r.room ? `#${r.room.channel}` : "this conversation") : null;
  const rv = S.revealed.value;
  const feeds = S.feeds.value;
  const hooks = S.webhooks.value;
  const personal = S.personalFeeds.value?.filter((f) => !f.revoked);
  const [form, setForm] = useState<null | "incoming" | "outgoing">(null);
  return (
    <div class="panel" role="region" aria-label="Integrations">
      <header class="room-head">
        <h2>Integrations</h2>
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button>
      </header>
      <div class="panel-body">
        {rv && (
          <div class="revealed" id="revealed" role="status">
            {rv.kind === "feed" && rv.urls && (
              <>
                <p class="small">Feed created. Its address is the password — anyone with it can read the feed. It isn't shown again; revoke it below if it leaks.</p>
                {(Object.entries(rv.urls) as [string, string][]).map(([fmt, url]) => (
                  <div class="secret-row" key={fmt}><span class="fmt">{fmt === "json" ? "JSON Feed" : fmt === "rss" ? "RSS" : "Atom"}</span><code class="feed-url" data-format={fmt}>{url}</code><button class="link small" onClick={() => copy(url)}>Copy</button></div>
                ))}
              </>
            )}
            {rv.kind === "incoming" && rv.url && (
              <>
                <p class="small">POST Slack-format JSON (<code>{"{\"text\": \"…\"}"}</code> or <code>blocks</code>) to this address. It isn't shown again.</p>
                <div class="secret-row"><code id="hookUrl">{rv.url}</code><button class="link small" onClick={() => copy(rv.url!)}>Copy</button></div>
              </>
            )}
            {rv.kind === "outgoing" && rv.secret && (
              <>
                <p class="small">Deliveries are signed with this secret (<code>SubEtha-Signature</code>). It isn't shown again.</p>
                <div class="secret-row"><code id="hookSecret">{rv.secret}</code><button class="link small" onClick={() => copy(rv.secret!)}>Copy</button></div>
              </>
            )}
            <button class="link small" onClick={() => { S.revealed.value = null; }}>Done</button>
          </div>
        )}

        <h3>Feeds</h3>
        <p class="muted small">
          RSS, Atom and JSON Feed for a feed reader. Each feed reads one room, thread or your inbox as you, with a read-only address you can revoke.
        </p>
        <div class="row">
          {r && "channel" in r.room && !S.currentChannel.value?.member ? null : r && <button class="secondary small" id="feedRoomBtn" onClick={() => void S.createFeed("room")}>Feed of {roomLabel}</button>}
          {S.thread.value && <button class="secondary small" id="feedThreadBtn" onClick={() => void S.createFeed("thread")}>Feed of this thread</button>}
          <button class="secondary small" id="feedInboxBtn" onClick={() => void S.createFeed("inbox")}>Feed of my inbox</button>
        </div>
        {feeds === null ? <p class="muted">Loading…</p> : feeds.filter((f) => !f.revoked).length === 0 ? <p class="muted small">You have no feeds in @{w.ws}.</p> : (
          <ul class="integrations" id="feedList">
            {feeds.filter((f) => !f.revoked).map((f) => <FeedRow key={f.id} f={f} />)}
          </ul>
        )}

        <h3>Feeds across workspaces</h3>
        <p class="muted small">
          One address for your notifications in every workspace you're in. You pay for each read, and anyone with the address can read it. For a feed of a search, search all workspaces first.
        </p>
        <div class="row"><button class="secondary small" id="personalFeedBtn" onClick={() => void S.createPersonalFeed("inbox")}>Feed of all my notifications</button></div>
        {personal && personal.length > 0 && (
          <ul class="integrations" id="personalFeedList">{personal.map((f) => <FeedRow key={f.id} f={f} personal />)}</ul>
        )}

        <h3>Webhooks{channel ? <> in #{channel}</> : null}</h3>
        {!channel ? <p class="muted small">Open a channel you're in to see its webhooks.</p> : (
          <>
            <p class="muted small">
              An <b>incoming</b> webhook posts what a script sends it — Slack payloads work unchanged. An <b>outgoing</b> webhook sends
              the channel's messages to a URL and posts its answer. The channel's policy decides whether each is allowed.
            </p>
            <div class="row">
              <button class={`secondary small${form === "incoming" ? " on" : ""}`} id="addIncomingBtn" onClick={() => setForm(form === "incoming" ? null : "incoming")}>Add incoming</button>
              <button class={`secondary small${form === "outgoing" ? " on" : ""}`} id="addOutgoingBtn" onClick={() => setForm(form === "outgoing" ? null : "outgoing")}>Add outgoing</button>
            </div>
            {form && <WebhookForm direction={form} channel={channel} done={() => setForm(null)} />}
            {hooks === null ? <p class="muted">Loading…</p> : hooks.length === 0 ? <p class="muted small">No webhooks in #{channel}.</p> : (
              <ul class="integrations" id="hookList">
                {hooks.map((h) => <WebhookRow key={h.id} h={h} />)}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function FeedRow({ f, personal }: { f: ChatFeed | PersonalChatFeed; personal?: boolean }) {
  const where = personal ? (f.scope === "search" ? `Search: ${f.query}` : "All your notifications")
    : f.scope === "inbox" ? "Your inbox" : f.scope === "search" ? `Search: ${f.query}` : !("created_by" in f) ? "" : `${f.channel ? `#${f.channel}` : "A conversation"}${f.scope === "thread" ? " · thread" : ""}`;
  return (
    <li>
      <div><b>{f.title}</b> <span class="muted small">{where}</span></div>
      <div class="muted small">Created {new Date(f.created_at * 1000).toLocaleDateString()} · {f.last_read_at ? `last read ${new Date(f.last_read_at * 1000).toLocaleString()}` : "never read"}</div>
      <button class="link small danger" onClick={() => void (personal ? S.revokePersonalFeed(f.id) : S.revokeFeed(f.id))}>Revoke</button>
    </li>
  );
}

function WebhookRow({ h }: { h: ChatWebhook }) {
  return (
    <li class={h.disabled ? "disabled" : ""}>
      <div><b>{h.name}</b> <span class="muted small">{h.direction}{h.direction === "outgoing" ? ` → ${h.url} (${h.format})` : ""}{h.bot ? ` · posts as @${h.bot}` : ""}</span></div>
      <div class="muted small">
        {h.triggers?.length ? <>Triggers: {h.triggers.join(", ")} · </> : null}
        {h.last_at ? <>Last {new Date(h.last_at * 1000).toLocaleString()}{h.last_status ? ` (${h.last_status})` : ""}</> : "Never used"}
        {h.failures ? ` · ${h.failures} failure${h.failures === 1 ? "" : "s"}` : ""}
        {h.disabled ? " · disabled" : ""}
      </div>
      <span class="row">
        <button class="link small" onClick={() => void S.setWebhook(h.id, { disabled: !h.disabled })}>{h.disabled ? "Enable" : "Disable"}</button>
        <button class="link small" onClick={() => void S.setWebhook(h.id, { rotate: true })}>{h.direction === "incoming" ? "New URL" : "New secret"}</button>
        <button class="link small danger" onClick={() => void S.deleteWebhook(h.id)}>Delete</button>
      </span>
    </li>
  );
}

function WebhookForm({ direction, channel, done }: { direction: "incoming" | "outgoing"; channel: string; done: () => void }) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [slack, setSlack] = useState(false);
  const [triggers, setTriggers] = useState("");
  const submit = async (e: Event) => {
    e.preventDefault();
    const base = { channel, ...(name.trim() ? { name: name.trim() } : {}) };
    const t = triggers.split(",").map((x) => x.trim()).filter(Boolean);
    const ok = await S.createWebhook(direction === "incoming" ? { direction, ...base } : { direction, ...base, url: url.trim(), format: slack ? "slack" : "subetha", ...(t.length ? { triggers: t } : {}) });
    if (ok) done();
  };
  return (
    <form class="hook-form" id="hookForm" onSubmit={submit}>
      <label class="small">Name <input value={name} placeholder={direction === "incoming" ? "CI alerts" : "Deploy bot"} onInput={(e) => setName(e.currentTarget.value)} /></label>
      {direction === "outgoing" && (
        <>
          <label class="small">URL <input type="url" required value={url} placeholder="https://example.com/hook" onInput={(e) => setUrl(e.currentTarget.value)} /></label>
          <label class="small">Trigger words <input value={triggers} placeholder="deploy, status (blank: every message)" onInput={(e) => setTriggers(e.currentTarget.value)} /></label>
          <label class="small"><input type="checkbox" checked={slack} onChange={(e) => setSlack(e.currentTarget.checked)} /> Send Slack's outgoing-webhook format</label>
        </>
      )}
      <div class="row"><button type="submit" class="small">Create</button><button type="button" class="link small" onClick={done}>Cancel</button></div>
    </form>
  );
}

// ---------- search (spec/chat.md §10.2, CHAT_PLAN.md S4) ----------

/** The sidebar's search box: Enter searches the workspace (or every workspace, if that's the scope) and opens the results. */
function SearchBox({ ws }: { ws: string }) {
  const [q, setQ] = useState("");
  const label = S.searchAll.value ? "Search all workspaces" : `Search @${ws}`;
  return (
    <form class="search-box" role="search" onSubmit={(e) => { e.preventDefault(); if (q.trim()) void S.runSearch(q.trim(), S.searchSort.value, false, S.searchAll.value); }}>
      <input id="searchBox" type="search" placeholder={label} aria-label={label} value={q} onInput={(e) => setQ(e.currentTarget.value)} />
    </form>
  );
}

/** Home's search box: always every workspace. */
function HomeSearch() {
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

function SearchPanel() {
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
