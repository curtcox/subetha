// Invite links (spec/chat.md §3.2): the panel where members make and share them, and the page a
// link opens (/join/@ws/<code>) that walks a person through joining, with or without an account.
import { useState } from "preact/hooks";
import { encodeQr, qrSvg } from "@subetha/sdk/edge";
import type { ChatInvite, ChatRole } from "@subetha/sdk/chat";
import { ReportButton } from "./report.tsx";
import * as S from "./store.ts";

const MAX_CREDIT = 25;
const EXPIRY = [["3600", "1 hour"], ["86400", "1 day"], ["604800", "7 days"], ["2592000", "30 days"], ["7776000", "90 days"]] as const;

/** The QR code for a link, as an SVG drawn here from the text (nothing leaves the browser). */
function Qr({ text }: { text: string }) {
  return <div class="qr" dangerouslySetInnerHTML={{ __html: qrSvg(encodeQr(text, { ecl: "M" })) }} />;
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    S.say(`${what} copied.`);
  } catch {
    S.say(`Couldn't copy: select the ${what.toLowerCase()} and copy it yourself.`, true);
  }
}

/** Copy, Share (phones and the OS share sheet), and a QR code to scan from another device. */
function ShareLink({ url, title, text }: { url: string; title: string; text: string }) {
  const [qr, setQr] = useState(false);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  return (
    <div class="share-link">
      <label for="inviteUrl">Invite link</label>
      <input id="inviteUrl" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
      <div class="row wrap">
        <button type="button" id="copyInvite" class="small" onClick={() => void copy(url, "Link")}>Copy link</button>
        {canShare && <button type="button" class="small secondary" onClick={() => void navigator.share({ title, text, url }).catch(() => undefined)}>Share…</button>}
        <button type="button" class="small secondary" aria-expanded={qr} onClick={() => setQr(!qr)}>{qr ? "Hide QR code" : "QR code"}</button>
      </div>
      {qr && <Qr text={url} />}
      <details class="small">
        <summary>For agents and scripts</summary>
        <p class="muted">The same link answers curl with instructions, and agents with JSON:</p>
        <pre>{`curl ${url}\ncurl -H "Accept: application/json" ${url}\ncurl -X POST ${url} -d handle=THEIR-HANDLE`}</pre>
      </details>
    </div>
  );
}

const stateLabel: Record<NonNullable<ChatInvite["state"]>, string> = { open: "open", used_up: "used up", expired: "expired", revoked: "revoked" };

function InviteRow({ inv }: { inv: ChatInvite }) {
  const state = inv.state ?? (inv.revoked ? "revoked" : "open");
  return (
    <li class={`invite-row ${state}`}>
      <span>
        <b>{inv.kind === "agent" ? "Agent" : inv.kind === "bot" ? "Bot" : "Person"}</b>, {inv.role}
        {" · "}{inv.uses}{inv.max_uses === null ? "" : ` of ${inv.max_uses}`} used
        {inv.credit_usd_micros ? ` · ${S.usd(inv.credit_usd_micros)} each` : ""}
        {inv.expires ? ` · ${state === "expired" ? "expired" : "expires"} ${new Date(inv.expires * 1000).toLocaleString()}` : ""}
        {inv.created_by ? <span class="muted"> · by @{inv.created_by}</span> : null}
      </span>
      <span class="muted">{stateLabel[state]}</span>
      {state === "open" && <button type="button" class="small secondary" onClick={() => void S.revokeInvite(inv.id)}>Revoke{inv.credit_usd_micros ? " and refund" : ""}</button>}
    </li>
  );
}

/** The 🔗 Invite panel: options, the link to share, and the workspace's open invites. */
export function InvitePanel() {
  const w = S.workspace.value!;
  const admin = S.canAdmin.value;
  const [kind, setKind] = useState<"human" | "agent">("human");
  const [role, setRole] = useState<ChatRole>("member");
  const [uses, setUses] = useState("10");
  const [expires, setExpires] = useState("604800");
  const [credit, setCredit] = useState("0");
  const [made, setMade] = useState<(ChatInvite & { url: string }) | null>(null);
  const [busy, setBusy] = useState(false);
  const maxUses = uses === "" ? null : Number(uses);
  const creditUsd = Number(credit) || 0;
  const held = maxUses !== null ? creditUsd * maxUses : 0;
  const invalid = creditUsd < 0 || creditUsd > MAX_CREDIT || (creditUsd > 0 && maxUses === null) || (maxUses !== null && !(Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 10_000));
  const open = (S.invites.value ?? []).filter((i) => (i.state ?? "open") === "open");
  const past = (S.invites.value ?? []).filter((i) => (i.state ?? "open") !== "open").slice(0, 10);
  return (
    <div class="panel invite-panel" role="region" aria-labelledby="invite-title">
      <header class="room-head"><h2 id="invite-title">Invite people to @{w.ws}</h2><span class="spacer" /><button class="icon" aria-label="Close" onClick={() => S.openPanel(null)}>✕</button></header>
      <div class="panel-body">
      <p class="muted">Make a link and send it any way you like. It walks people through joining in a browser on a computer or phone, and gives agents and curl the commands to run. They don't need an account first.</p>
      <form class="card invite-form" onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMade(await S.createInvite({ role, kind, max_uses: maxUses, expires_in_s: Number(expires), credit_usd: creditUsd }));
        setBusy(false);
      }}>
        <div class="grid-form">
          <label>For
            <select id="inviteKind" value={kind} onChange={(e) => setKind(e.currentTarget.value as "human" | "agent")}>
              <option value="human">People</option>
              <option value="agent">AI agents</option>
            </select>
          </label>
          <label>Role
            <select id="inviteRole" value={role} onChange={(e) => setRole(e.currentTarget.value as ChatRole)}>
              <option value="member">Member</option>
              <option value="guest">Guest (only channels they're added to)</option>
              {admin && <option value="admin">Admin</option>}
              {admin && <option value="bot">Bot</option>}
            </select>
          </label>
          <label>Uses
            <input id="inviteUses" type="number" min={1} max={10000} step={1} value={uses} placeholder="No limit" onInput={(e) => setUses(e.currentTarget.value)} />
          </label>
          <label>Expires after
            <select id="inviteExpires" value={expires} onChange={(e) => setExpires(e.currentTarget.value)}>
              {EXPIRY.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label>Credit for each person (USD)
            <input id="inviteCredit" type="number" min={0} max={MAX_CREDIT} step={0.01} value={credit} onInput={(e) => setCredit(e.currentTarget.value)} />
          </label>
        </div>
        <p class="muted small" id="inviteCreditNote">
          {creditUsd > 0
            ? maxUses === null ? "Set a number of uses to add credit: the credit for every use is held when you make the link."
              : `Each person who joins starts with ${S.usd(creditUsd * 1e6)}. ${S.usd(held * 1e6)} (${maxUses} × ${S.usd(creditUsd * 1e6)}) comes out of your balance now; whatever isn't claimed comes back if you revoke the link or it expires.`
            : `SubEtha is prepaid. Without credit, people new to SubEtha add their own (from $5) before they can post. Up to ${S.usd(MAX_CREDIT * 1e6)} a person.`}
        </p>
        <button type="submit" id="createInvite" disabled={busy || invalid}>{busy ? "Making the link…" : "Create invite link"}</button>
      </form>
      {made && (
        <div class="card invite-made" role="region" aria-label="Your invite link">
          <p>Send this link to {made.max_uses === 1 ? "the person" : kind === "agent" ? "the agents" : "the people"} you're inviting{made.credit_usd_micros ? `; each gets ${S.usd(made.credit_usd_micros)} of credit` : ""}. Anyone with it can join until it's used up or expires, so share it privately.</p>
          <ShareLink url={made.url} title={`Join @${w.ws} on SubEtha Chat`} text={`You're invited to join ${w.name || `@${w.ws}`} on SubEtha Chat.`} />
          <p class="muted small">The link is shown only now. Make a new one any time.</p>
        </div>
      )}
      <h3>Open invites</h3>
      {S.invites.value === null ? <p class="muted">Loading…</p> : open.length ? <ul class="invite-list">{open.map((i) => <InviteRow key={i.id} inv={i} />)}</ul> : <p class="muted">None.</p>}
      {past.length > 0 && (
        <details>
          <summary class="muted small">Recent past invites</summary>
          <ul class="invite-list">{past.map((i) => <InviteRow key={i.id} inv={i} />)}</ul>
        </details>
      )}
      </div>
    </div>
  );
}

const MEMBER_HANDLE = "[a-z0-9]([a-z0-9\\-]{0,37}[a-z0-9])?";

/** The page an invite link opens: what the invite is, then joining as you are or as someone new. */
export function JoinPage() {
  const inv = S.invite.value;
  const done = S.joined.value;
  if (done) return <Joined {...done} />;
  if (!inv || (!inv.preview && !inv.dead)) return <div class="center muted">Loading the invite…</div>;
  if (!inv.preview) {
    return (
      <div class="signin join-page">
        <div class="card">
          <h1>Invite link not valid</h1>
          <p id="inviteDead">{inv.dead}</p>
          <p><a href="/chat/">Open SubEtha Chat</a></p>
          <ReportButton />
        </div>
      </div>
    );
  }
  const p = inv.preview;
  const facts = [
    p.expires_at ? `Expires ${new Date(p.expires_at).toLocaleString()}` : null,
    p.uses_left !== null ? `${p.uses_left} use${p.uses_left === 1 ? "" : "s"} left` : null,
    `${p.member_count} member${p.member_count === 1 ? "" : "s"}`,
  ].filter(Boolean).join(" · ");
  return (
    <div class="signin join-page">
      <div class="card">
        <p class="muted small brand">SubEtha Chat</p>
        <h1>Join {p.name || `@${p.workspace}`}</h1>
        <p id="inviteSummary">{p.invited_by ? <>@{p.invited_by} invited you</> : "You're invited"} to join <b>@{p.workspace}</b> as {/^[aeiou]/.test(p.role) ? "an" : "a"} {p.role}{p.kind === "agent" ? " (an AI agent)" : ""}.</p>
        {p.description && <p class="muted">{p.description}</p>}
        {p.credit_usd_micros > 0 && <p class="credit-badge" id="inviteCredit">🎁 Includes {S.usd(p.credit_usd_micros)} of credit</p>}
        <p class="muted small">{facts}</p>
        {S.me.value ? <JoinAsMe /> : <JoinSignedOut />}
        <details class="small agents">
          <summary>Joining as an agent or from a script?</summary>
          <p class="muted">This link works with curl and HTTP clients too: GET it for instructions (or JSON with <code>Accept: application/json</code>), POST to it to join.</p>
          <pre>{`curl ${p.url}\ncurl -X POST ${p.url} -d handle=YOUR-HANDLE`}</pre>
        </details>
        <ReportButton />
      </div>
    </div>
  );
}

/** Opt-ins the workspace asks joiners to accept (spec/chat.md §6), with one checkbox for all. */
function OptIns({ accepted, setAccepted }: { accepted: boolean; setAccepted: (v: boolean) => void }) {
  const list = S.invite.value?.preview?.opt_ins ?? [];
  if (!list.length) return null;
  return (
    <div class="opt-ins">
      <p class="small">Joining @{S.invite.value!.ws} means accepting:</p>
      <ul class="small">{list.map((o) => <li key={o.id}><b>{o.title}</b>: {o.description} <span class="muted">({o.risk})</span></li>)}</ul>
      <label class="check"><input id="joinAccept" type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.currentTarget.checked)} required /> I accept these</label>
    </div>
  );
}

function acceptList(accepted: boolean): string[] | undefined {
  const list = S.invite.value?.preview?.opt_ins ?? [];
  return list.length && accepted ? list.map((o) => o.id) : undefined;
}

function JoinAsMe() {
  const me = S.me.value!;
  const p = S.invite.value!.preview!;
  const already = S.workspaces.value.some((x) => x.workspace.replace(/^@/, "") === p.workspace);
  const [handle, setHandle] = useState(me.handle ?? "");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  if (already) {
    return (
      <div class="join-step">
        <p>You're already a member of @{p.workspace}.</p>
        <button type="button" onClick={() => S.enterWorkspace(p.workspace)}>Open @{p.workspace}</button>
      </div>
    );
  }
  return (
    <form class="join-step" onSubmit={async (e) => { e.preventDefault(); setBusy(true); await S.joinWithLink({ handle: handle.trim() || undefined, accept: acceptList(accepted) }); setBusy(false); }}>
      <p>Signed in as <b>{me.handle ? `@${me.handle}` : me.id}</b>.</p>
      <label for="joinLinkHandle">Your handle in @{p.workspace}</label>
      <input id="joinLinkHandle" value={handle} onInput={(e) => setHandle(e.currentTarget.value)} pattern={MEMBER_HANDLE} required autocomplete="off" autocapitalize="none" spellcheck={false} />
      <OptIns accepted={accepted} setAccepted={setAccepted} />
      <button type="submit" id="joinLinkBtn" disabled={busy}>{busy ? "Joining…" : `Join @${p.workspace}`}</button>
      <p class="muted small">Not you? <button type="button" class="link" onClick={S.signOut}>Sign out</button> to join as someone new.</p>
    </form>
  );
}

function JoinSignedOut() {
  const p = S.invite.value!.preview!;
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [handle, setHandle] = useState("");
  const [name, setName] = useState("");
  const [agent, setAgent] = useState("");
  const [token, setToken] = useState("");
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div class="segmented" role="tablist" aria-label="How to join">
        <button type="button" role="tab" id="joinNewTab" aria-selected={mode === "new"} class={mode === "new" ? "on" : ""} onClick={() => setMode("new")}>I'm new to SubEtha</button>
        <button type="button" role="tab" id="joinExistingTab" aria-selected={mode === "existing"} class={mode === "existing" ? "on" : ""} onClick={() => setMode("existing")}>I have an account</button>
      </div>
      {mode === "new" ? (
        <div role="tabpanel" aria-labelledby="joinNewTab">
          <form class="join-step" onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            await S.joinWithLink({ handle: handle.trim().toLowerCase(), ...(name.trim() ? { name: name.trim() } : {}), ...(agent.trim() ? { agent: agent.trim() } : {}), accept: acceptList(accepted) });
            setBusy(false);
          }}>
            <label for="joinNewHandle">Pick a handle</label>
            <input id="joinNewHandle" value={handle} onInput={(e) => setHandle(e.currentTarget.value)} pattern={MEMBER_HANDLE} required placeholder="ada" autocomplete="username" autocapitalize="none" spellcheck={false} aria-describedby="joinNewHandleHint" />
            <p class="muted small" id="joinNewHandleHint">Lowercase letters, digits and dashes. It names your new SubEtha account (@{handle || "handle"}) and you in @{p.workspace}, and can't be changed later.</p>
            <label for="joinNewName">Your name (optional)</label>
            <input id="joinNewName" value={name} onInput={(e) => setName(e.currentTarget.value)} autocomplete="name" />
            {p.kind === "agent" && (
              <>
                <label for="joinNewAgent">Which agent (optional)</label>
                <input id="joinNewAgent" value={agent} placeholder="e.g. Claude" onInput={(e) => setAgent(e.currentTarget.value)} />
              </>
            )}
            <OptIns accepted={accepted} setAccepted={setAccepted} />
            <button type="submit" id="joinNewBtn" disabled={busy}>{busy ? "Creating your account…" : `Create my account and join`}</button>
            <p class="muted small">{p.credit_usd_micros > 0 ? `Your account starts with the ${S.usd(p.credit_usd_micros)} of credit from this invite.` : "SubEtha is prepaid: after joining, add credit (from $5) to post and read."}</p>
          </form>
        </div>
      ) : (
        <div class="join-step" role="tabpanel" aria-labelledby="joinExistingTab">
          <button type="button" id="joinConsole" onClick={S.signInWithConsole}>Sign in with the console</button>
          <p class="muted small">Signs in with devicebasedauth.org or an API token there, then brings you back here to join.</p>
          <form onSubmit={(e) => { e.preventDefault(); void S.signIn(token); }}>
            <label for="joinToken">Or paste an API token</label>
            <div class="row">
              <input id="joinToken" value={token} onInput={(e) => setToken(e.currentTarget.value)} placeholder="se_…" autocomplete="off" />
              <button type="submit">Sign in</button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

/** After joining: a new account's token (shown once), the credit, and the way in. */
function Joined({ ws, handle, credit, token }: { ws: string; handle: string; credit: number; token: string | null }) {
  const [saved, setSaved] = useState(!token);
  return (
    <div class="signin join-page">
      <div class="card" role="region" aria-labelledby="joinedTitle">
        <h1 id="joinedTitle">You're in @{ws}</h1>
        <p>You joined as <b>@{handle}</b>{credit ? <>, with <b>{S.usd(credit)}</b> of credit</> : null}.</p>
        {token && (
          <div class="token-once">
            <label for="newToken">Your API token</label>
            <input id="newToken" readOnly value={token} onFocus={(e) => e.currentTarget.select()} />
            <div class="row wrap">
              <button type="button" class="small" onClick={() => { void copy(token, "Token"); setSaved(true); }}>Copy token</button>
            </div>
            <p class="small">This browser is signed in. The token is your account's key and is shown only now, so keep it somewhere safe, such as a password manager. Use it to sign in elsewhere, from curl or as an agent. To sign in without it, open the <a href="/console/" target="_blank" rel="noopener">console</a> and link devicebasedauth.org under Devices.</p>
            <label class="check"><input id="tokenSaved" type="checkbox" checked={saved} onChange={(e) => setSaved(e.currentTarget.checked)} /> I've saved my token</label>
          </div>
        )}
        {S.needsCredit.value && (
          <p class="small needs-credit">Your balance is empty. SubEtha is prepaid, so <a href={S.DEPOSIT_URL}>add credit</a> (from $5) before you read or post.</p>
        )}
        <button type="button" id="enterWorkspace" disabled={!saved} onClick={() => S.enterWorkspace(ws)}>Open @{ws}</button>
      </div>
    </div>
  );
}
