// The message list: keyboard navigation, the virtual window, the outbox and ephemeral
// answers, and each message with its attachments and link preview.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ChatMessage, ChatPreview } from "@subetha/sdk/chat";
import { emojiView, QUICK_REACTIONS } from "./emoji.ts";
import { Emoji, firstLink, MessageBody, type RenderContext } from "./markdown.tsx";
import { formatDuration, formatSize, kindOf, relayFile, thumbUrl, type PreparedAttachment } from "./media.ts";
import { EmojiPicker } from "./picker.tsx";
import { authorName, dayOf, groupsWith } from "./messages.ts";
import { computeVirtualWindow, findNewMessagesIndex } from "./list.ts";
import { outboxForRoom } from "./outbox.ts";
import { chatOrigins, relayOrigin } from "./relay.ts";
import * as S from "./store.ts";
import { RemindMenu, addEmoji } from "./room.tsx";

/**
 * Keyboard reading of a message list: the list is one Tab stop (the last message you were on, or
 * the newest); ↑/↓, Home and End move between messages, the focused message shows its actions
 * (Tab reaches them), and Escape goes back to the composer.
 */
export function useMessageKeys(scroller: { current: HTMLDivElement | null }) {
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

export function MessageList(props: { messages: ChatMessage[]; ctx: RenderContext; hasMore: boolean; hasNewer: boolean; loading: boolean; unreadMarker: string | null }) {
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
export function OutboxQueue({ ws, room, thread }: { ws: string; room: Parameters<typeof outboxForRoom>[2]; thread?: string }) {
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
export function Ephemerals({ ctx, room, thread }: { ctx: RenderContext; room: string; thread?: string }) {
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

export function Message({ m, ctx, compact, inThread }: { m: ChatMessage; ctx: RenderContext; compact: boolean; inThread?: boolean }) {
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
      {list.map((a, i) => <li key={i} class={`att att-${relayFile(a.url, relayOrigin) ? kindOf(a.type) : "file"}`}><AttachmentView a={a} /></li>)}
    </ul>
  );
}

export function AttachmentView({ a }: { a: PreparedAttachment }) {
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
  const local = !!a.enc || relayFile(a.url, relayOrigin);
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
    const poster = !a.enc && a.poster && relayFile(a.poster, relayOrigin) ? thumbUrl(a.poster, 640) : undefined;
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
  const url = firstLink(text, chatOrigins);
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
