// The notifications panel: where the viewer's chat inbox is routed (browser push, SMS, calls),
// and whether paid escalation lets phone endpoints get chat notifications.
import { useEffect, useState } from "preact/hooks";
import type { ChatMechanismView } from "@subetha/sdk/chat";
import { step } from "./report.tsx";
import * as S from "./store.ts";

const DELAYS: [number, string][] = [[0, "right away"], [60, "after 1 minute unread"], [300, "after 5 minutes unread"], [900, "after 15 minutes unread"], [3600, "after 1 hour unread"]];
const PRIORITIES: [number | "", string][] = [["", "everything"], [4, "mentions, DMs and reminders"], [5, "urgent only"]];

export function NotificationsPanel() {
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
  const label = (e: S.EndpointRow) => `${kindLabel(e.kind)} ${e.here ? "(this device)" : e.address}`;
  const routed = new Set(data?.routes.map((r) => r.endpoint_id));
  const usable = data?.endpoints.filter((e) => e.verified && !routed.has(e.id)) ?? [];
  const webpushRoute = data?.routes.find((r) => data.endpoints.find((e) => e.id === r.endpoint_id)?.here) ?? null;
  // SMS, calls and WhatsApp from chat need mechanism paid_escalation (workspace-wide here).
  const paid = S.wsPolicy.value?.mechanisms.find((m) => m.id === "paid_escalation");
  const phone = (k: string) => k === "sms" || k === "voice" || k === "whatsapp";
  const togglePush = async () => {
    setPushBusy(true);
    setPushStatus(null);
    try {
      if (webpushRoute) {
        if (await S.disableBrowserPush()) {
          setPushStatus("Browser push turned off for this device.");
          void reload();
        }
      } else {
        const res = await S.enableBrowserPush();
        setPushStatus(res.message);
        step("notifications", { on: res.on, said: res.message, permission: globalThis.Notification?.permission ?? "none" });
        if (res.on) void reload();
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
        {error ? <p class="error small">{error}. Endpoints are managed with a console session or an admin token: <a href={S.CONSOLE_URL}>open the console</a>.</p> : data === undefined ? <p class="muted">Loading…</p> : (
          <>
            <h3>Routed to</h3>
            {data!.routes.length ? (
              <ul class="routes" id="inboxRoutes">
                {data!.routes.map((r) => {
                  const e = data!.endpoints.find((x) => x.id === r.endpoint_id);
                  return (
                    <li key={r.id}>
                      <span>{e ? label(e) : r.endpoint_id}</span>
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
                  {usable.map((e) => <option key={e.id} value={e.id}>{label(e)}{phone(e.kind) && paid && !paid.applies ? " (needs paid escalation)" : ""}</option>)}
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
            ) : <p class="muted small">Add and verify a phone number, email or browser push endpoint in the <a href={S.CONSOLE_URL}>console</a> to route notifications to it.</p>}
          </>
        )}
      </div>
    </div>
  );
}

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
