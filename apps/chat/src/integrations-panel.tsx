// The integrations panel (spec/chat.md §9): feeds and webhooks.
import { useState } from "preact/hooks";
import type { ChatFeed, PersonalChatFeed, ChatWebhook } from "@subetha/sdk/chat";
import * as S from "./store.ts";

const copy = (text: string) => { void navigator.clipboard?.writeText(text).then(() => S.say("Copied"), () => {}); };

/** Feeds of the open room, thread or your inbox, and the open channel's webhooks (spec/chat.md §9). */
export function IntegrationsPanel() {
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
