// The bar above the app, and "Things to try": each leads to a feature, and ticks itself off when the
// visitor has used it.
import { effect, signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { currentPath } from "@subetha/chat/src/address.ts";
import * as S from "@subetha/chat/src/store.ts";
import { addressees } from "./agents/agents.ts";
import type { DemoEvent, DemoRelay } from "./relay/relay.ts";

type Panel = Parameters<typeof S.openPanel>[0];
interface Thing {
  id: string; title: string; how: ComponentChildren;
  /** Where it's done: a path, a sample message by its mark (and a reply to it), and a panel to open there. */
  at: { path: string; mark?: string; reply?: string; panel?: Panel };
  done: (e: DemoEvent, relay: DemoRelay) => boolean;
}

const room = (name: string) => `/chat/@tidepool/${name}`;
const mine = (e: DemoEvent, relay: DemoRelay) => "by" in e && e.by.account === relay.state.me.id;
const asked = (method: string, path: RegExp) => (e: DemoEvent, relay: DemoRelay) => e.type === "request" && e.account === relay.state.me.id && e.method === method && path.test(e.path);
const opened = (topic: string) => (e: DemoEvent) => e.type === "listen" && e.topic === topic;

const GROUPS: { title: string; things: Thing[] }[] = [
  {
    title: "Work with agents",
    things: [
      { id: "ask", title: "Ask an agent what you missed", how: <>Write <code>@scout what did I miss?</code> in any channel. It answers in a thread, with links.</>, at: { path: room("general") }, done: (e, r) => e.type === "post" && mine(e, r) && addressees(e.ws, e.room, e.message).length > 0 },
      { id: "approve", title: "Approve a release", how: <>Agents prepared it, you decide. React with 👍, then watch it roll out.</>, at: { path: room("release-2-4") }, done: (_, r) => !!r.state.scenes.release },
      { id: "draft", title: "Check an agent's draft", how: <>Buoy won't guess, and won't send without you. React with 👍 to its draft.</>, at: { path: room("support"), mark: "regatta", reply: "regatta-draft" }, done: (e, r) => e.type === "react" && mine(e, r) && e.message.id === r.state.marks["regatta-draft"] },
      { id: "drill", title: "Lead an incident", how: <>Run <code>/oncall drill</code>. The agents bring the facts, and you choose what to do.</>, at: { path: room("incidents") }, done: (_, r) => !!r.state.scenes.drill?.vars.choice },
      { id: "agents", title: "Read what agents tell each other", how: <>How they share work, hand it over, and decide whom to trust.</>, at: { path: room("agents") }, done: opened("@tidepool/c_agents") },
      { id: "invite", title: "Invite an agent", how: <>Choose <i>agent</i> and make the link. Here, one joins a few seconds later.</>, at: { path: room("general"), panel: "invite" }, done: asked("POST", /\/invites$/) },
      { id: "policy", title: "Decide what agents may do", how: <>Tick <i>Show every mechanism</i> and turn <i>AI agents may post</i> off. Then mention one, and hear nothing.</>, at: { path: room("support"), panel: "policy" }, done: asked("PUT", /\/policy$/) },
    ],
  },
  {
    title: "Keep up",
    things: [
      { id: "thread", title: "Answer in a thread", how: <>Open one under any message here. Each explains a feature.</>, at: { path: room("start-here"), mark: "h-threads" }, done: (e, r) => e.type === "post" && mine(e, r) && !!e.message.thread },
      { id: "search", title: "Search by meaning", how: <>Choose <i>By meaning</i>: “outage” also finds “failing” and “down”.</>, at: { path: `${room("general")}?search=outage` }, done: asked("GET", /\/search\?.*sort=semantic/) },
      { id: "later", title: "Deal with it later", how: <>🔖 on a message saves it, ⏰ reminds you. So does <code>/remind in 1 minute stretch</code>.</>, at: { path: room("research"), mark: "decision" }, done: asked("POST", /\/me\/(later|reminders)$/) },
      { id: "command", title: "Run a slash command", how: <>Type <code>/tide Skagen</code> or <code>/deploy staging</code>. Agents answer these.</>, at: { path: room("release-2-4") }, done: asked("POST", /\/commands$/) },
    ],
  },
  {
    title: "Trust and reach",
    things: [
      { id: "members", title: "See who vouches for an agent", how: <>The member list says what each agent is, and who invited it.</>, at: { path: room("agents"), panel: "members" }, done: () => false },
      { id: "sealed", title: "Open an encrypted channel", how: <>It really is encrypted, in your browser. ⚙ shows each device and its safety number.</>, at: { path: room("contracts") }, done: opened("@tidepool/c_contracts") },
      { id: "join", title: "Join with an invite link", how: <>Follow the Open Tides link to join a workspace of volunteers.</>, at: { path: room("general"), mark: "open-tides" }, done: asked("POST", /^\/(v1\/chat\/open-tides\/)?join\b|^\/join\//) },
      { id: "everywhere", title: "Search every workspace", how: <><i>All workspaces</i> shows that Harbor Guild felt the NorthSea outage too.</>, at: { path: `${room("general")}?search=NorthSea&scope=all` }, done: asked("GET", /^\/v1\/chat\/search\?/) },
    ],
  },
];
const THINGS = GROUPS.flatMap((g) => g.things);

const tried = signal<readonly string[]>([]);
const open = signal(false);
const WIDE = "(min-width: 1280px)";

/** Opens a panel once the room it's for is on screen. */
function openWhenThere(path: string, panel: Panel) {
  const name = path.split("/").at(-1)!;
  const stop = effect(() => {
    const r = S.room.value;
    if (!r || !("channel" in r.room) || r.room.channel !== name) return;
    queueMicrotask(() => { stop(); S.openPanel(panel); });
  });
}

function goTo(relay: DemoRelay, { path, mark, reply, panel }: Thing["at"]) {
  if (!matchMedia(WIDE).matches) open.value = false;
  const id = mark ? relay.state.marks[mark] : undefined;
  if (currentPath() !== path || id) S.navigate(id ? `${path}/${id}${reply ? `?reply=${relay.state.marks[reply]}` : ""}` : path);
  else S.openPanel(null);
  if (panel) openWhenThere(path, panel);
}

/** Notes what the visitor tries. Called before the app starts, since opening a room can count. */
export function watchTour(relay: DemoRelay) {
  const sync = () => { if (relay.state.tried.length !== tried.value.length) tried.value = [...relay.state.tried]; };
  const tick = (id: string) => { if (!relay.state.tried.includes(id)) { relay.state.tried.push(id); relay.changed(); sync(); } };
  // After the event has run its course: a reaction may have started a conversation.
  relay.watch((e) => setTimeout(() => { for (const t of THINGS) if (!relay.state.tried.includes(t.id) && t.done(e, relay)) tick(t.id); }));
  effect(() => { if (S.panel.value === "members") tick("members"); });
  sync();
  return sync;
}

export function startTour(isNew: boolean) { open.value = isNew && matchMedia(WIDE).matches; }

export function Bar({ restart }: { restart: () => void }) {
  return (
    <header class="demo-bar">
      <span class="demo-what"><b>Chat demo.</b> <span>Invented people, scripted agents. Nothing you do here leaves your browser.</span></span>
      <button type="button" class="small" id="tourBtn" aria-expanded={open.value} aria-controls="tour" onClick={() => { open.value = !open.value; }}>Things to try <span class="count">{tried.value.length}/{THINGS.length}</span></button>
      <button type="button" class="secondary small" id="restartBtn" title="Forget what you did and begin again" onClick={restart}>Start over</button>
      <a class="small demo-real" href="https://subetha.us/chat/">Use it for real</a>
    </header>
  );
}

export function Tour({ relay }: { relay: DemoRelay }) {
  if (!open.value) return null;
  return (
    <aside class="tour" id="tour" aria-label="Things to try">
      <div class="tour-head"><h2>Things to try</h2><button type="button" class="icon" aria-label="Close things to try" onClick={() => { open.value = false; }}>✕</button></div>
      <p class="muted small">The people are invented, the agents follow scripts, and nothing leaves your browser. Do these in any order; each ticks itself off. Or ask <b>@pilot</b> how something works.</p>
      {GROUPS.map((g) => (
        <section key={g.title}>
          <h3>{g.title}</h3>
          <ul>
            {g.things.map((t) => {
              const did = tried.value.includes(t.id);
              return (
                <li key={t.id} class={did ? "did" : ""} data-thing={t.id}>
                  <span class="tick" role="img" aria-label={did ? "Done" : "Not yet"}>{did ? "✓" : ""}</span>
                  <div><button type="button" class="link" onClick={() => goTo(relay, t.at)}>{t.title}</button><div class="small muted">{t.how}</div></div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </aside>
  );
}
