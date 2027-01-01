// The room pane: its header, bookmarks, files, jumping to a date, levels and reminders.
import { useComputed } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { ChatLevel, ChatMessage } from "@subetha/sdk/chat";
import { Composer, type ComposerData } from "./composer.tsx";
import { type RenderContext } from "./markdown.tsx";
import { AloneInChannel } from "./members.tsx";
import { DocLink, EncryptionOffNotice, PrivacyBadge } from "./privacy.tsx";
import { collectRoomFiles, filterRoomFiles, type FileFilter } from "./gallery.ts";
import { chatOrigins } from "./relay.ts";
import { routePath } from "./route.ts";
import { t } from "./strings.ts";
import * as S from "./store.ts";
import { AttachmentView, Ephemerals, MessageList, OutboxQueue } from "./message-list.tsx";
import { OptInPrompt } from "./policy-panel.tsx";
import { when } from "./reminders-panel.tsx";
import { dmLabel } from "./sidebar.tsx";

export function useRenderContext(): RenderContext | null {
  return useComputed(() => {
    const w = S.workspace.value;
    if (!w) return null;
    return {
      ws: w.ws,
      channels: new Map(w.channels.map((c) => [c.name, c.private])),
      handles: new Set(w.members.map((m) => m.handle)),
      self: w.you.handle,
      origins: chatOrigins,
      emoji: S.customEmoji.value,
      onUnknownEmoji: S.unknownEmoji,
    };
  }).value;
}

export function useComposerData(): ComposerData {
  return useComputed(() => {
    const w = S.workspace.value;
    return { ws: w?.ws ?? "", members: w?.members ?? [], channels: (w?.channels ?? []).filter((c) => c.member || !c.private), emoji: S.customEmoji.value, commands: S.commandsFor(S.room.value?.room ?? null) };
  }).value;
}

/** Guests and bots can't add custom emoji; everyone else gets the picker's "Add" form. */
export function addEmoji(): { onAddEmoji?: (name: string, bytes: Uint8Array, type: string) => Promise<boolean> } {
  const role = S.workspace.value?.you.role;
  return role && role !== "guest" && role !== "bot" ? { onAddEmoji: S.addCustomEmoji } : {};
}

export function RoomPane() {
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
          ? <button class="link small" id="roomMembersBtn" title={ch.private ? "See who's here and add people" : "See who's here"} aria-label={ch.private ? `${ch.member_count} · Add people — see who's here` : `${ch.member_count} ${ch.member_count === 1 ? "member" : "members"} — see who's here`} onClick={() => S.openPanel("members")}>👥 {ch.member_count}{ch.private ? <span class="add-hint"> · Add people</span> : null}</button>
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
            <p class="key-waiting muted" id="keyWaiting" role="status">Waiting for this room's key. It comes from a device that has it, another of yours or another member's, when the room is open there. <DocLink section="end-to-end-encrypted-channels">Why?</DocLink></p>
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
export function FilesPanel() {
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

export function RemindMenu({ m }: { m: ChatMessage }) {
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
