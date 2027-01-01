// Keeps the demo in this browser's storage and in step between tabs. Nothing else is stored, and
// nothing is sent. Other demos share this page's origin, so only keys of the chat app are touched.
import type { Envelope } from "@subetha/sdk";
import { DemoRelay } from "./relay/relay.ts";
import type { DemoState } from "./relay/state.ts";
import { freshState, VERSION } from "./story/seed.ts";

const KEY = "chatDemo.state";
/** The sample week is told relative to now, so after this long it's told again. */
const OLD_MS = 12 * 3600_000;
const APP_KEYS = /^subetha\.(chat|account$|kept\.)/;

type News = { type: "changed" } | { type: "event"; topic: string; env: Envelope } | { type: "restart" };

function saved(): DemoState | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as DemoState | null;
    return s?.version === VERSION && Date.now() - s.seeded_at < OLD_MS ? s : null;
  } catch { return null; }
}

/** Forgets the demo, and what the chat app kept about it. */
function forget() {
  try {
    for (const k of Object.keys(localStorage)) if (k === KEY || APP_KEYS.test(k)) localStorage.removeItem(k);
    for (const k of Object.keys(sessionStorage)) if (APP_KEYS.test(k)) sessionStorage.removeItem(k);
  } catch { /* storage is off: nothing was kept */ }
}

export interface Kept { relay: DemoRelay; isNew: boolean; restart: () => void }

export async function openDemo(onOtherTab: () => void): Promise<Kept> {
  const before = saved();
  if (!before) forget();
  const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("chatDemo");
  let due: ReturnType<typeof setTimeout> | null = null, left = false;
  const save = () => {
    if (due) clearTimeout(due);
    due = null;
    if (left) return;
    // Full or switched off: the demo still works, and starts over when it's reloaded.
    try { localStorage.setItem(KEY, JSON.stringify(relay.state)); } catch { return; }
    tabs?.postMessage({ type: "changed" } satisfies News);
  };
  const relay = new DemoRelay(before ?? await freshState(), () => { due ??= setTimeout(save, 60); });
  relay.onEmit = (topic, env) => { save(); tabs?.postMessage({ type: "event", topic, env } satisfies News); };
  addEventListener("pagehide", () => { if (due) save(); });
  const leave = () => { left = true; history.replaceState(null, "", location.pathname); location.reload(); };
  tabs?.addEventListener("message", (m: MessageEvent<News>) => {
    if (m.data.type === "restart") leave();
    else if (m.data.type === "event") relay.deliver(m.data.topic, m.data.env);
    else if (!due) { relay.state = saved() ?? relay.state; onOtherTab(); }
  });
  save();
  return { relay, isNew: !before, restart: () => { left = true; forget(); tabs?.postMessage({ type: "restart" } satisfies News); leave(); } };
}

/** Runs `f` in one tab at a time: here now, or when the tab that runs it closes. */
export function inOneTab(f: () => void) {
  if (!navigator.locks) { f(); return; }
  void navigator.locks.request("chatDemo", () => { f(); return new Promise(() => {}); });
}
