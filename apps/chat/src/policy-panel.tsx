// The policy panel (spec/chat.md §6): mechanisms per layer, consent, opt-ins and the audit log.
import { useState } from "preact/hooks";
import type { ChatMechanismView, ChatPolicy, MechanismState } from "@subetha/sdk/chat";
import { DocLink } from "./privacy.tsx";
import * as S from "./store.ts";

/** Asks to accept opt-in mechanisms before joining (the relay answered consent_required). */
export function OptInPrompt({ where, onAccept }: { where: string; onAccept: (ids: string[]) => void }) {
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

export function PolicyPanel() {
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
