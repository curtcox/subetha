// The thread pane.
import { useEffect, useRef, useState } from "preact/hooks";
import { Composer } from "./composer.tsx";
import { groupsWith } from "./messages.ts";
import { routePath } from "./route.ts";
import * as S from "./store.ts";
import { Ephemerals, Message, OutboxQueue, useMessageKeys } from "./message-list.tsx";
import { addEmoji, useComposerData, useRenderContext } from "./room.tsx";

export function ThreadPane() {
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
