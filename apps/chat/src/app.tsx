// SubEtha Chat's screens: sign-in, the workspace home, and the sidebar, room and thread panes.
import type { ComponentChildren } from "preact";
import { useComputed } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ChatMessage, ChatPreview } from "@subetha/sdk/chat";
import { Composer, type ComposerData } from "./composer.tsx";
import { emojiView, QUICK_REACTIONS } from "./emoji.ts";
import { Emoji, firstLink, MessageBody, type RenderContext } from "./markdown.tsx";
import { formatDuration, formatSize, kindOf, relayFile, thumbUrl, type PreparedAttachment } from "./media.ts";
import { EmojiPicker } from "./picker.tsx";
import { authorName, dayOf, groupsWith } from "./messages.ts";
import { routePath } from "./route.ts";
import * as S from "./store.ts";

export function App() {
  if (S.booting.value) return <div class="center muted">Loading…</div>;
  return (
    <>
      {S.me.value ? <Shell /> : <SignIn />}
      {S.toast.value && <div class={`toast${S.toast.value.error ? " error" : ""}`} role="status">{S.toast.value.text}</div>}
    </>
  );
}

// ---------- sign-in ----------

function SignIn() {
  const [t, setT] = useState("");
  return (
    <div class="signin">
      <div class="card">
        <h1>SubEtha Chat</h1>
        <p class="muted">Channels, threads and DMs on the SubEtha relay.</p>
        <button id="consoleSignin" onClick={S.signInWithConsole}>Sign in with the console</button>
        <p class="muted small">Signs in with devicebasedauth.org or an API token there, then comes back here.</p>
        <form onSubmit={(e) => { e.preventDefault(); void S.signIn(t); }}>
          <label for="token">Or paste an API token</label>
          <div class="row">
            <input id="token" value={t} onInput={(e) => setT(e.currentTarget.value)} placeholder="se_…" autocomplete="off" />
            <button id="tokenSignin" type="submit">Sign in</button>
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
      <Sidebar />
      <main class="main">
        {r.view === "home" || !ws ? <Home /> : S.room.value ? <RoomPane /> : <NoRoom />}
      </main>
      {showThread && <ThreadPane />}
    </div>
  );
}

function Sidebar() {
  const w = S.workspace.value;
  const r = S.route.value;
  const [form, setForm] = useState<null | "channel" | "dm" | "invite">(null);
  const [invite, setInvite] = useState<string | null>(null);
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
          <Section title="Channels" action={() => setForm(form === "channel" ? null : "channel")} actionLabel="Create a channel">
            {form === "channel" && <NewChannel done={() => setForm(null)} />}
            <ul class="rooms">
              {w.channels.filter((c) => !c.archived).map((c) => {
                const href = routePath({ view: "room", ws: w.ws, room: { channel: c.name } });
                return (
                  <li key={c.name}>
                    <a href={href} class={`${href === current ? "active" : ""}${c.member ? "" : " unjoined"}`}>
                      <span class="sigil">{c.private ? "🔒" : "#"}</span>{c.name}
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
                return <li key={d.id}><a href={href} class={href === current ? "active" : ""}><span class="sigil">@</span>{dmLabel(d.members, w.you.handle)}</a></li>;
              })}
            </ul>
          </Section>
          {S.canAdmin.value && (
            <div class="side-actions">
              <button class="secondary small" id="inviteBtn" onClick={async () => { setForm("invite"); setInvite(await S.createInvite()); }}>Invite people</button>
              {form === "invite" && invite && (
                <div class="invite">
                  <div class="muted small">Share this code (10 uses, 7 days). They join with workspace <b>{w.ws}</b>:</div>
                  <code id="inviteCode">{invite}</code>
                </div>
              )}
            </div>
          )}
        </>
      )}
      <div class="me">
        <span title={S.me.value?.id}>{w ? `@${w.you.handle}` : S.me.value?.handle ? `@${S.me.value.handle}` : S.me.value?.id}</span>
        <button class="link" onClick={S.signOut}>Sign out</button>
      </div>
    </nav>
  );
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
  return (
    <form class="side-form" onSubmit={async (e) => { e.preventDefault(); await S.createChannel({ name, private: priv }); done(); }}>
      <input aria-label="Channel name" placeholder="channel-name" value={name} onInput={(e) => setName(e.currentTarget.value)} required pattern="#?[a-zA-Z][a-zA-Z0-9_-]*" />
      <label class="check"><input type="checkbox" checked={priv} onChange={(e) => setPriv(e.currentTarget.checked)} /> Private</label>
      <button type="submit" class="small">Create</button>
    </form>
  );
}

function NewDm({ done }: { done: () => void }) {
  const [who, setWho] = useState("");
  const w = S.workspace.value!;
  return (
    <form class="side-form" onSubmit={async (e) => { e.preventDefault(); await S.openDm(who.split(/[\s,]+/)); done(); }}>
      <input aria-label="Handles" placeholder="@alice, @bob" value={who} onInput={(e) => setWho(e.currentTarget.value)} list="member-handles" required />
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
          <label for="joinCode">Invite code</label>
          <input id="joinCode" placeholder="inv_…" value={code} onInput={(e) => setCode(e.currentTarget.value)} required autocomplete="off" />
          <label for="joinHandle">Your handle there (optional)</label>
          <input id="joinHandle" placeholder={mine ?? ""} value={handle} onInput={(e) => setHandle(e.currentTarget.value)} />
          <button type="submit" id="joinBtn">Join</button>
        </form>
      </div>
    </div>
  );
}

const bare = (ws: string) => ws.replace(/^@/, "");

function NoRoom() {
  return <div class="center muted">Pick a channel, or create one with + in the sidebar.</div>;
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
    return { ws: w?.ws ?? "", members: w?.members ?? [], channels: (w?.channels ?? []).filter((c) => c.member || !c.private), emoji: S.customEmoji.value };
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
  const title = isChannel ? `${ch?.private ? "🔒 " : "#"}${name}` : dmLabel(dm?.members ?? [], w.you.handle);

  return (
    <div class="room">
      <header class="room-head">
        <h2 id="roomTitle">{title}</h2>
        {ch?.topic_line && <span class="muted topic-line">{ch.topic_line}</span>}
        <span class="spacer" />
        {ch && <span class="muted small">{ch.member_count} {ch.member_count === 1 ? "member" : "members"}</span>}
        <span class={`live-dot${r.live ? " on" : ""}`} title={r.live ? "Live" : "Connecting…"} aria-label={r.live ? "Live" : "Connecting"} />
        {isChannel && joined && name !== "general" && <button class="link small" onClick={() => void S.leaveChannel(name!)}>Leave</button>}
      </header>
      {!joined ? (
        <div class="center">
          {ch ? (
            <div class="card narrow">
              <p>You haven't joined <b>#{name}</b>.</p>
              {ch.description && <p class="muted">{ch.description}</p>}
              <button id="joinChannel" onClick={() => void S.joinChannel(name!)}>Join #{name}</button>
            </div>
          ) : <p class="muted">This channel doesn't exist, or it's private.</p>}
        </div>
      ) : (
        <>
          <MessageList messages={r.messages} ctx={ctx} hasMore={r.hasMore} hasNewer={r.hasNewer} loading={r.loading} />
          <Composer
            key={routePath({ view: "room", ws: r.ws, room: r.room })}
            data={data}
            label={`Message ${title}`}
            placeholder={`Message ${title}`}
            onSend={(text, attachments) => S.send(text, { attachments })}
            onUpload={S.upload}
            {...addEmoji()}
            autoFocus
          />
        </>
      )}
    </div>
  );
}

function MessageList(props: { messages: ChatMessage[]; ctx: RenderContext; hasMore: boolean; hasNewer: boolean; loading: boolean }) {
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const lastHighlight = useRef<string | null>(null);
  const hl = S.highlight.value;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (hl && hl !== lastHighlight.current) {
      const target = el.querySelector<HTMLElement>(`[data-id="${hl}"]`);
      if (target) {
        target.scrollIntoView({ block: "center" });
        lastHighlight.current = hl;
        return;
      }
    }
    if (!hl && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [props.messages, hl]);

  const onScroll = () => {
    const el = scroller.current!;
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  return (
    <div class="messages" ref={scroller} onScroll={onScroll} role="log" aria-live="polite" aria-label="Messages">
      {props.hasMore && <div class="more"><button class="link" onClick={() => void S.loadOlder()}>Load older messages</button></div>}
      {props.loading && <div class="center muted">Loading…</div>}
      {!props.loading && !props.messages.length && <div class="center muted">No messages yet. Say hello!</div>}
      {props.messages.map((m, i) => {
        const prev = props.messages[i - 1];
        const newDay = !prev || dayOf(prev.time) !== dayOf(m.time);
        return (
          <div key={m.id}>
            {newDay && <div class="day"><span>{new Date(m.time * 1000).toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })}</span></div>}
            <Message m={m} ctx={props.ctx} compact={!newDay && groupsWith(prev, m)} />
          </div>
        );
      })}
      {props.hasNewer && <div class="more"><button class="link" onClick={S.jumpToLatest}>Jump to the latest messages</button></div>}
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
            {m.enc ? <div class="body muted"><em>Encrypted message</em></div> : m.message ? <MessageBody text={m.message} contentType={m.content_type} ctx={ctx} /> : null}
            {Array.isArray(m.attachments) && m.attachments.length > 0 && <Attachments list={m.attachments as PreparedAttachment[]} />}
            {m.message && m.content_type !== "text/plain" && !m.enc && <LinkPreview text={m.message} />}
            {m.edited_at && <span class="muted small edited" title={new Date(m.edited_at * 1000).toLocaleString()}>(edited)</span>}
          </>
        )}
        {m.pinned_at && <div class="pinned small">📌 Pinned</div>}
        {!deleted && m.reactions.length > 0 && (
          <div class="reactions">
            {m.reactions.map((x) => (
              <button key={x.emoji} class={`reaction${x.accounts.includes(me.id) ? " mine" : ""}`} onClick={() => void S.toggleReaction(m, x.emoji)} title={`${x.count} reacted with ${x.emoji}`} aria-pressed={x.accounts.includes(me.id)}>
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
          {QUICK_REACTIONS.slice(0, 3).map((code) => {
            const v = emojiView(code);
            const label = v.kind === "text" ? v.text : code;
            return <button key={code} class="icon" title={`React with ${label} ${code}`} aria-label={`React with ${label}`} onClick={() => void S.toggleReaction(m, code)}>{label}</button>;
          })}
          <span class="picker-anchor">
            <button class="icon" title="Add reaction" aria-label="Add reaction" aria-expanded={picking} onClick={() => setPicking(!picking)}>☺︎+</button>
            {picking && <EmojiPicker label="Add reaction" custom={ctx.emoji} onPick={(c) => void S.toggleReaction(m, `:${c.name}:`)} onClose={() => setPicking(false)} {...(adder ? { onAdd: adder } : {})} />}
          </span>
          {isRoot && !inThread && <button class="icon" title="Reply in thread" aria-label="Reply in thread" onClick={() => S.showThread(m.id)}>💬</button>}
          <button class="icon" title="Copy link" aria-label="Copy link" onClick={() => void S.copyLink(m)}>🔗</button>
          <button class="icon" title={m.pinned_at ? "Unpin" : "Pin"} aria-label={m.pinned_at ? "Unpin" : "Pin"} onClick={() => void S.togglePin(m)}>📌</button>
          {mine && m.message !== undefined && !m.enc && <button class="icon" title="Edit" aria-label="Edit" onClick={() => { setDraft(m.message ?? ""); setEditing(true); }}>✏️</button>}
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
  const name = a.name ?? "attachment";
  if (!a.url) return <span>📎 {name}</span>;
  const local = relayFile(a.url, location.origin);
  const kind = local ? kindOf(a.type) : "file";
  const dims = a.width && a.height ? { width: a.width, height: a.height } : {};
  const meta = [formatSize(a.size), a.duration !== undefined ? formatDuration(a.duration) : ""].filter(Boolean).join(" · ");
  const caption = <div class="att-caption small"><a href={a.url} target="_blank" rel="noopener noreferrer" download={name}>{name}</a>{meta && <span class="muted"> · {meta}</span>}</div>;
  if (kind === "image") {
    return (
      <a href={a.url} target="_blank" rel="noopener noreferrer" title={name}>
        <img src={thumbUrl(a.url, 640)} alt={name} loading="lazy" {...dims} style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
      </a>
    );
  }
  if (kind === "video") {
    const poster = a.poster && relayFile(a.poster, location.origin) ? thumbUrl(a.poster, 640) : undefined;
    return (
      <figure>
        <video controls preload="metadata" playsInline src={a.url} {...(poster ? { poster } : {})} {...dims} aria-label={name}
          style={a.width && a.height ? { aspectRatio: `${a.width} / ${a.height}` } : undefined} />
        {caption}
      </figure>
    );
  }
  if (kind === "audio") return <figure><audio controls preload="metadata" src={a.url} aria-label={name} />{caption}</figure>;
  return <a class="file-card" href={a.url} target="_blank" rel="noopener noreferrer" download={local ? name : undefined}>📎 <span>{name}</span>{a.size !== undefined && <span class="muted small"> {formatSize(a.size)}</span>}</a>;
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
        <button class="icon" aria-label="Close thread" title="Close thread" onClick={S.closeThread}>✕</button>
      </header>
      <div class="messages" ref={scroller}>
        {root ? <Message m={root} ctx={ctx} compact={false} inThread /> : t.loading ? <div class="center muted">Loading…</div> : <div class="center muted">This thread is gone.</div>}
        <div class="replies-count muted small">{replies.length} {replies.length === 1 ? "reply" : "replies"}</div>
        {replies.map((m, i) => <Message key={m.id} m={m} ctx={ctx} compact={groupsWith(replies[i - 1], m)} inThread />)}
      </div>
      {root && !root.deleted_at && (
        <Composer
          key={t.root}
          data={data}
          label="Reply in thread"
          placeholder="Reply…"
          autoFocus
          onSend={async (text, attachments) => S.send(text, { thread: t.root, broadcast, attachments })}
          onUpload={S.upload}
          {...addEmoji()}
          extra={channel ? <label class="check small"><input type="checkbox" checked={broadcast} onChange={(e) => setBroadcast(e.currentTarget.checked)} /> Also send to #{channel}</label> : null}
        />
      )}
    </aside>
  );
}
