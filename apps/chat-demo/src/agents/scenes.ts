// Conversations that play out while the visitor watches, and sometimes wait for them. How far each
// has got is kept with the demo's state, so a reload continues it.
import type { Cast, Place } from "./cast.ts";

const WS = "tidepool";
const RELEASE: Place = { ws: WS, room: "c_release-2-4" }, INCIDENTS: Place = { ws: WS, room: "c_incidents" }, AGENTS: Place = { ws: WS, room: "c_agents" };

/** A step: seconds to wait first, then what happens. Answering "wait" leaves the next step to the visitor. */
type Step = [number, (c: Cast, vars: Record<string, string>) => Promise<unknown> | unknown];

const bar = (percent: number) => `\`${"█".repeat(percent / 10)}${"░".repeat(10 - percent / 10)}\` ${percent}%`;
const thread = (p: Place, id: string | undefined): Place => ({ ...p, ...(id ? { thread: id } : {}) });
const approval = (c: Cast) => c.relay.state.marks.approval;
const keep = async (vars: Record<string, string>, name: string, id: Promise<string | null>) => { vars[name] = (await id) ?? ""; };

/** The pilot's direct message with the visitor. */
function pilotRoom(c: Cast): Place | null {
  const ws = c.relay.state.workspaces.find((w) => w.name === WS), pilot = ws?.members.find((m) => m.handle === "pilot");
  const room = ws?.rooms.find((r) => r.id.startsWith("d_") && Object.keys(r.members).length === 2 && !!pilot && pilot.account in r.members && c.me.id in r.members);
  return room ? { ws: WS, room: room.id } : null;
}
const pilot = (c: Cast, text: string) => { const p = pilotRoom(c); return p ? c.say(p, "pilot", text) : Promise.resolve(null); };

const SCENES: Record<string, Step[]> = {
  /** The visitor approved 2.4. */
  release: [
    [0.8, (c) => c.say(thread(RELEASE, approval(c)), "lookout", "Thank you, @sam. Starting now. If errors go over 0.1%, I stop by myself and tell you.")],
    [1.6, (c, v) => keep(v, "progress", c.say(RELEASE, "coda", `**Rolling out 2.4** ${bar(20)}`))],
    [2.4, (c, v) => c.edit(RELEASE, "coda", v.progress!, `**Rolling out 2.4** ${bar(50)}`)],
    [1.4, (c) => c.say(thread(RELEASE, approval(c)), "lookout", "Half of all marinas, and quiet: 0 new errors, 95% of requests under 175 ms.")],
    [2.6, (c, v) => c.edit(RELEASE, "coda", v.progress!, `**Rolling out 2.4** ${bar(80)}`)],
    [2.4, (c, v) => c.edit(RELEASE, "coda", v.progress!, `**2.4 is out** ${bar(100)}`)],
    [0.6, (c, v) => { for (const [who, emoji] of [["priya", "🎉"], ["tomas", "🎉"], ["leo", "🚀"]] as const) c.react(RELEASE, who, v.progress, emoji); }],
    [1.2, (c) => { c.react(RELEASE, "lookout", approval(c), "✅"); return c.say(thread(RELEASE, approval(c)), "lookout", "**Done: 2.4 is at every marina.** No new errors. I'll keep a closer eye on it until tomorrow.", { also: true }); }],
    [2.5, (c) => c.say({ ws: WS, room: "c_support" }, "desk", "**Porto Largo Marina** writes: \"The first offer just went out, with a little bell. The berth was taken four minutes later!\"")],
    [1.5, (c) => c.say(RELEASE, "maya", "Your first release, @sam, and in your first week. Well done, all of you. 🎉")],
  ],

  /** A practice incident, with the visitor in the lead. */
  drill: [
    [1.5, (c, v) => keep(v, "root", c.say(INCIDENTS, "lookout", "🟠 **Drill: offers are slow.** _This is practice. Nothing is wrong with production._ Sending an offer takes 4 seconds; normal is 0.2. @sam, you're in the lead. Updates in this thread."))],
    [1.5, (c, v) => c.react(INCIDENTS, "coda", v.root, "👀")],
    [2.2, (c, v) => c.say(thread(INCIDENTS, v.root), "coda", "Looking. It started two minutes after this morning's change to the waitlist table. That change dropped an index, so every offer reads the whole list.")],
    [2.4, (c, v) => { v.asked = String(Date.now()); return c.say(thread(INCIDENTS, v.root), "lookout", `Two ways out, @sam:
- **roll back**: 50 seconds, and nothing is lost
- **fix it**: about 10 minutes, and we keep the change

I'd roll back. It's your decision: answer *roll back* or *fix it* here.`).then(() => "wait"); }],
    [1, (c, v) => { v.took = String(Math.max(1, Math.round((Date.now() - Number(v.asked)) / 1000))); return keep(v, "work", c.say(thread(INCIDENTS, v.root), "coda", v.choice === "fix" ? "Putting the index back…" : "Rolling back…")); }],
    [2.6, (c, v) => c.edit(INCIDENTS, "coda", v.work!, v.choice === "fix" ? "Index is back. It took 9 minutes, which this drill skips." : "Rolled back in 48 seconds. I'll bring the change back with its index, as a separate patch.")],
    [1.8, (c, v) => c.say(thread(INCIDENTS, v.root), "lookout", `✅ **Drill over.** Offers take 0.2 seconds again. You decided in ${v.took} seconds, with the facts in front of you. In a real one I'd also page @leo, and @buoy would answer the marinas that write in.`, { also: true })],
    [1, (c, v) => { for (const who of ["leo", "maya"]) c.react(INCIDENTS, who, v.root, "👏"); }],
  ],

  /** Two agents finish a piece of work while the visitor reads #agents. */
  handoff: [
    [3.5, (c, v) => keep(v, "root", c.say(AGENTS, "scout", "@coda about the two marinas I marked *unsure*: Open Tides has an answer. Hanko's eastern gauge was cleaned in May and agrees with the harbor's own, so use that one. I asked there, in their workspace, as a member of it."))],
    [1.6, (c, v) => c.react(AGENTS, "coda", v.root, "👀")],
    [3, (c, v) => c.say(thread(AGENTS, v.root), "coda", "Thank you. Hanko uses the eastern gauge now, and a test says why. That was the last open question from [[a-handoff]]")],
    [0.8, (c, v) => c.react(AGENTS, "coda", v.root, "✅")],
    [2, (c, v) => c.react(AGENTS, "lookout", v.root, "👍")],
  ],

  /** The pilot says hello, shortly after the demo opens for the first time. */
  hello: [
    [7, (c) => c.relay.state.scenes.tour ? null : pilot(c, "Want to be shown around? Say \"start\" and I'll take you through four small steps, or just ask me something.")],
  ],

  /** Four steps with the pilot. Each waits for the visitor to do it. */
  tour: [
    [1.2, (c, v) => keep(v, "react", pilot(c, "**1 of 4.** Point at this message and react to it with any emoji.")).then(() => "wait")],
    [0.8, (c, v) => keep(v, "thread", pilot(c, "That's how you say \"seen\" here without a word. **2 of 4.** Now reply to *this* message in a thread: point at it and choose 💬.")).then(() => "wait")],
    [0.8, (c) => pilot(c, "The thread keeps its own conversation, off to the side. **3 of 4.** Back here, type `/tide Skagen` and send it.").then(() => "wait")],
    [1.5, (c) => pilot(c, "@scout answered that one. **4 of 4.** Ask an agent for something: go to #general and write `@scout what did I miss?`").then(() => "wait")],
    [4, (c) => pilot(c, "That's all you need to work with people and agents here. **Things to try** has the rest: approving a release, leading a drill, an encrypted room. Have fun!")],
  ],
};

export class Director {
  private readonly cast: Cast;
  private readonly running = new Set<string>();
  constructor(cast: Cast) { this.cast = cast; }

  private scene(name: string) { return this.cast.relay.state.scenes[name]; }

  /** Plays a scene from its start, unless it has been played. With `again`, a finished one may be repeated. */
  start(name: string, again = false) {
    const s = this.scene(name);
    if (this.running.has(name) || (s && !(again && s.done))) return;
    this.cast.relay.state.scenes[name] = { step: 0, vars: {} };
    void this.play(name);
  }

  waitingAt(name: string): number | null { const s = this.scene(name); return s?.waiting ? s.step : null; }
  varsOf(name: string) { return this.scene(name)?.vars ?? {}; }

  /** Goes on with a scene that waits for the visitor. */
  go(name: string, vars: Record<string, string> = {}) {
    const s = this.scene(name);
    if (!s?.waiting) return;
    delete s.waiting;
    Object.assign(s.vars, vars);
    void this.play(name);
  }

  /** Continues what was playing when the page was closed. */
  resume() {
    for (const [name, s] of Object.entries(this.cast.relay.state.scenes)) if (!s.done && !s.waiting) void this.play(name);
  }

  private async play(name: string) {
    if (this.running.has(name)) return;
    this.running.add(name);
    try {
      for (let s = this.scene(name); s && !s.done && !s.waiting; s = this.scene(name)) {
        const step = SCENES[name]?.[s.step];
        if (!step) { s.done = true; break; }
        await this.cast.wait(step[0]);
        const now = this.scene(name);
        if (!now) return;
        // Counted before it happens: after a reload, a step is skipped rather than said twice.
        now.step++;
        const wait = await step[1](this.cast, now.vars) === "wait";
        if (wait) now.waiting = true;
        this.cast.relay.changed();
      }
    } finally {
      this.running.delete(name);
      this.cast.relay.changed();
    }
  }
}
