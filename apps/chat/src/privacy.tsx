// A channel's privacy and end-to-end encryption (docs/chat-privacy.md): what each means — who can
// see the channel, and who can read what's written in it — explained to every member, with links
// to the full details; changed by the channel's owner (its creator) or an admin after they've read
// and confirmed what the change does. Also the notice shown when encryption was turned off in a room
// this browser saw encrypted: it must be read before the first message goes out in the clear.
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { ChatChannel } from "@subetha/sdk/chat";
import * as S from "./store.ts";

/** A link to a section of the privacy docs, opened beside the app. */
export function DocLink({ section, children, id }: { section: string; children: ComponentChildren; id?: string }) {
  return <a href={`${S.PRIVACY_DOCS}#${section}`} target="_blank" rel="noopener" class="doc-link" {...(id ? { id } : {})}>{children}</a>;
}

/** Who can see the channel, and who can read it, in a sentence each. */
function describe(ch: { private: boolean; encrypted?: boolean }, ws: string) {
  return {
    see: ch.private
      ? `Only its members can see it, read it and add people. Others in @${ws}, admins included, can't find it.`
      : `Everyone in @${ws} (except guests who weren't added) can find it, join it and read its whole history.`,
    read: ch.encrypted
      ? "Messages are encrypted on members' devices, to every device of every member. The relay stores only ciphertext and can't read them; who posted, when, reactions and mentions stay visible to it."
      : "Messages are protected in transit, but the relay stores them in a form it can read. That keeps search, link previews, feeds, webhooks and commands working, and notifications carry the text.",
  };
}

type Plan = { private: boolean; encrypted: boolean };

/** What changing `from` to `to` does, item by item, with the docs section that explains it. */
function consequences(from: Plan, to: Plan, ws: string): { text: string; section: string }[] {
  const out: { text: string; section: string }[] = [];
  if (to.encrypted && !from.encrypted) {
    if (!from.private) out.push({ text: `The channel becomes private: people in @${ws} who haven't joined lose access to it and its history.`, section: "making-a-channel-private" });
    out.push({ text: "From now on, messages are encrypted on members' devices. The relay can't read them.", section: "turning-encryption-on" });
    out.push({ text: "Earlier messages stay as they were: stored in a form the relay can read, still in exports and in members' search. Encryption isn't retroactive.", section: "turning-encryption-on" });
    out.push({ text: "Search of new messages, link previews, slash commands and AI transforms stop working here. Its feeds are revoked and its webhooks turned off.", section: "turning-encryption-on" });
    out.push({ text: "AI clients without a bridge can't post here any more.", section: "ai-clients-and-bridges" });
  }
  if (!to.encrypted && from.encrypted) {
    out.push({ text: "From now on, messages are sent in the clear: the relay can read and store them.", section: "turning-encryption-off" });
    out.push({ text: "Messages sent while it was encrypted stay encrypted. Only the devices that had the key can read them; people who join later can't.", section: "turning-encryption-off" });
    out.push({ text: "Every member sees a notice and confirms before their first unencrypted message.", section: "turning-encryption-off" });
  }
  if (to.private && !from.private && to.encrypted === from.encrypted) out.push({ text: `Only its current members can see it from now on. People in @${ws} who haven't joined lose access to it and its history.`, section: "making-a-channel-private" });
  if (!to.private && from.private) out.push({ text: `Everyone in @${ws} can find it, join it and read its whole history, including everything posted while it was private.`, section: "making-a-channel-public" });
  return out;
}

/** The ⚙ panel: the channel's privacy and encryption, explained; editable by its owner or an admin. */
export function ChannelSettingsPanel() {
  const w = S.workspace.value!;
  const ch = S.currentChannel.value;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!ch) return null;
  const now: Plan = { private: ch.private, encrypted: !!ch.encrypted };
  const draft = plan ?? now;
  const label = `${ch.encrypted ? "🔐 " : ch.private ? "🔒 " : "#"}${ch.name}`;
  const can = S.canChangeChannel(ch);
  const d = describe(ch, w.ws);
  const changes = consequences(now, draft, w.ws);
  // Weakening changes (exposing history or future messages) need an explicit "I understand".
  const risky = (!draft.private && now.private) || (!draft.encrypted && now.encrypted);
  const choose = (next: Plan) => { setPlan(next.private === now.private && next.encrypted === now.encrypted ? null : next); setConfirmed(false); };
  const apply = async () => {
    setBusy(true);
    try {
      const patch = { ...(draft.private !== now.private ? { private: draft.private } : {}), ...(draft.encrypted !== now.encrypted ? { encrypted: draft.encrypted } : {}) };
      if (await S.changeChannelPrivacy(ch.name, patch)) { setPlan(null); setConfirmed(false); }
    } finally { setBusy(false); }
  };

  return (
    <div class="panel" role="region" aria-label={`Settings of ${ch.name}`}>
      <header class="room-head">
        <h2 id="settingsTitle">Privacy and encryption of {label}</h2>
        <span class="spacer" />
        <button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button>
      </header>
      <div class="panel-body">
        <h3>Who can see it: {ch.private ? "🔒 Private" : "# Public"}</h3>
        <p id="seeNow">{d.see} <DocLink section={ch.private ? "private-channels" : "public-channels"}>More about {ch.private ? "private" : "public"} channels</DocLink></p>
        <h3>Who can read it: {ch.encrypted ? "🔐 End-to-end encrypted" : "Not end-to-end encrypted"}</h3>
        <p id="readNow">{d.read} <DocLink section={ch.encrypted ? "end-to-end-encrypted-channels" : "what-the-relay-can-always-see"}>{ch.encrypted ? "How encryption works here" : "What the relay can see"}</DocLink></p>
        {ch.encryption_changed_at ? (
          <p class="muted small" id="encryptionChanged">Encryption was turned {ch.encrypted ? "on" : "off"} {ch.encryption_changed_by ? `by @${ch.encryption_changed_by} ` : ""}on {new Date(ch.encryption_changed_at).toLocaleString()}.{!ch.encrypted && " Messages from while it was encrypted stay encrypted."}</p>
        ) : null}
        <p class="small"><DocLink section="at-a-glance" id="privacyDocsLink">Compare public, private and encrypted channels: visible to whom, encrypted to whom</DocLink></p>

        <h3>Change</h3>
        {!can ? (
          <p class="muted small" id="settingsReadOnly">{ch.name === "general" ? "#general is everyone's channel: it stays public and isn't encrypted." : `Only ${ch.created_by ? `@${ch.created_by}, who created it,` : "its creator"} or a workspace admin can change these.`}</p>
        ) : (
          <form class="privacy-form" onSubmit={(e) => { e.preventDefault(); if (plan && (!risky || confirmed) && !busy) void apply(); }}>
            <fieldset>
              <legend>Who can see it</legend>
              <label class="check"><input type="radio" name="vis" id="visPublic" checked={!draft.private} onChange={() => choose({ private: false, encrypted: false })} /> Public: everyone in @{w.ws}{draft.encrypted ? " (turns encryption off)" : ""}</label>
              <label class="check"><input type="radio" name="vis" id="visPrivate" checked={draft.private} onChange={() => choose({ ...draft, private: true })} /> Private: its members only</label>
            </fieldset>
            <fieldset>
              <legend>Who can read it</legend>
              <label class="check"><input type="checkbox" id="encToggle" checked={draft.encrypted} onChange={(e) => choose({ private: e.currentTarget.checked ? true : draft.private, encrypted: e.currentTarget.checked })} /> End-to-end encrypted: only members' devices{!draft.private ? " (makes it private)" : ""}</label>
            </fieldset>
            {plan && (
              <div class="card" id="changeReview" role="status">
                <p><b>If you save:</b></p>
                <ul>{changes.map((c, i) => <li key={i}>{c.text} <DocLink section={c.section}>Details</DocLink></li>)}</ul>
                <p class="muted small">Everyone in the channel sees a message saying what you changed.</p>
                {risky && (
                  <label class="check"><input type="checkbox" id="confirmRisk" checked={confirmed} onChange={(e) => setConfirmed(e.currentTarget.checked)} /> {!draft.encrypted && now.encrypted ? "I understand that new messages here will be readable by the relay." : "I understand that everyone in the workspace will be able to read the whole history."}</label>
                )}
                <p>
                  <button type="submit" id="saveSettings" disabled={busy || (risky && !confirmed)}>Save changes</button>{" "}
                  <button type="button" class="secondary" onClick={() => { setPlan(null); setConfirmed(false); }}>Cancel</button>
                </p>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}

/** In place of the composer: encryption was turned off in a room this browser saw encrypted. */
export function EncryptionOffNotice({ off }: { off: { by: string | null; at: number | null } }) {
  return (
    <div class="card encryption-off" id="encryptionOff" role="alert">
      <p><b>End-to-end encryption was turned off here</b>{off.by ? <> by @{off.by}</> : null}{off.at ? <> on {new Date(off.at).toLocaleString()}</> : null}.</p>
      <p>Messages you send now go out in the clear: the relay can read and store them. Messages from while it was encrypted stay encrypted. If you didn't expect this, ask the channel's owner or an admin before you post. <DocLink section="turning-encryption-off">What changed</DocLink></p>
      <button id="ackEncryptionOff" onClick={() => S.acknowledgeEncryptionOff()}>I understand: send unencrypted messages here</button>
    </div>
  );
}

/** The header's badge for the open channel: what it is, linking to what that means. */
export function PrivacyBadge({ ch }: { ch: ChatChannel }) {
  if (ch.encrypted) return <DocLink section="end-to-end-encrypted-channels" id="e2eeBadge"><span class="badge e2ee" title="End-to-end encrypted: only members' devices can read it; the relay sees only ciphertext. Click for details.">End-to-end encrypted</span></DocLink>;
  if (ch.private) return <DocLink section="private-channels" id="privateBadge"><span class="badge" title="Private: only its members can see it. Not end-to-end encrypted: the relay can read it. Click for details.">Private</span></DocLink>;
  return null;
}
