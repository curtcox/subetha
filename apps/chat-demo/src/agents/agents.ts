// What makes the sample members respond: who a message is for, what a reaction sets off, and who
// turns up when the visitor invites somebody. Only what the visitor does is answered, so the
// members never answer each other in circles.
import type { ChatMember, ChatMessage } from "@subetha/sdk/chat";
import { joinWorkspace } from "../relay/invites.ts";
import { reactionCode } from "../relay/reactions.ts";
import type { DemoEvent, DemoRelay } from "../relay/relay.ts";
import { isChannel, type DemoRoom, type DemoWorkspace } from "../relay/state.ts";
import { Cast, type Place } from "./cast.ts";
import { serveCommands } from "./commands.ts";
import { answerTo, type Answer } from "./rules.ts";
import { Director } from "./scenes.ts";
import { optIns } from "../relay/policy.ts";

const YES = new Set(["👍", "✅", "🚀", "💯", "👌", "🙌", "❤️", "🎉"].map(reactionCode));
/** Whom a visitor's agent invite brings, in turn. */
const NEWCOMERS = [["ferry", "Ferry", "Booking agent"], ["sextant", "Sextant", "Data agent"], ["plank", "Plank", "Design agent"]] as const;

/** The agents a message is for: those it mentions, the one in this DM, or the one this thread is with. */
export function addressees(ws: DemoWorkspace, room: DemoRoom, m: ChatMessage): ChatMember[] {
  const here = ws.members.filter((x) => x.kind === "agent" && x.account in room.members);
  const named = here.filter((x) => m.mentions?.includes(x.handle));
  if (named.length) return named.slice(0, 3);
  if (!isChannel(room)) return here.slice(0, 1);
  if (!m.thread || m.mentions?.length) return [];
  const said = room.messages.filter((x) => (x.id === m.thread || x.thread === m.thread) && x.id < m.id).reverse();
  const last = said.find((x) => x.from?.account !== m.from?.account);
  return here.filter((x) => x.account === last?.from?.account);
}

export function bringToLife(relay: DemoRelay, second = 1000): { cast: Cast; director: Director } {
  const cast = new Cast(relay, second), director = new Director(cast);
  serveCommands(cast, director);
  relay.watch((e) => {
    if (e.type === "listen") { if (e.topic === "@tidepool/c_agents") director.start("handoff"); }
    else if (e.type === "request") { if (e.account === cast.me.id && e.method === "POST") requested(cast, e); }
    else if (e.by.account !== cast.me.id) return;
    else if (e.type === "post") void heard(cast, director, e);
    else reacted(cast, director, e);
  });
  return { cast, director };
}

const isRelease = (cast: Cast, e: { ws: DemoWorkspace; message: ChatMessage }) => e.ws.name === "tidepool" && (e.message.thread ?? e.message.id) === cast.relay.state.marks.approval;

async function heard(cast: Cast, director: Director, { ws, room, message: m }: Extract<DemoEvent, { type: "post" }>) {
  const text = (m.message ?? "").toLowerCase(), place: Place = { ws: ws.name, room: room.id, ...(m.thread ? { thread: m.thread } : {}) };
  const released = !!cast.relay.state.scenes.release;
  if (isRelease(cast, { ws, message: m }) && !released) {
    if (/\b(stop|wait|hold|no|not yet|don't)\b/.test(text)) { await cast.wait(1); await cast.say(place, "lookout", "Holding at 10%. Nothing more happens until you react with 👍 or say *go*."); return; }
    if (/\b(yes|go|ship|approved?|ok|okay|sure|do it|lgtm)\b|👍|🚀/.test(text)) { director.start("release"); return; }
    await cast.wait(1);
    await cast.say(place, "lookout", "What I know after an hour at 10%: 0 new errors, 14 offers sent, 9 taken, and nobody has complained. If something does go wrong, going back takes 50 seconds. 👍 starts it, *wait* keeps it where it is.");
    return;
  }
  const drill = director.varsOf("drill").root;
  if (drill && m.thread === drill && director.waitingAt("drill") !== null) {
    const choice = /\bfix|forward|keep/.test(text) ? "fix" : /roll|back|revert|undo|yes|ok|agree|do it/.test(text) ? "back" : null;
    if (choice) { director.go("drill", { choice }); return; }
  }
  if (m.thread && m.thread === director.varsOf("tour").thread && director.waitingAt("tour") === 2) { director.go("tour"); return; }

  const agents = addressees(ws, room, m);
  if (agents.length && director.waitingAt("tour") === 4 && isChannel(room)) director.go("tour");
  // Asked in a channel, agents answer in a thread; in a DM, next to the question.
  const reply: Place = isChannel(room) && !m.thread ? { ...place, thread: m.id } : place;
  await Promise.all(agents.map((a, i) => answers(cast, director, ws, room, m, a.handle, reply, i)));
  if (!agents.length) await teammate(cast, ws, room, m, place);
}

async function answers(cast: Cast, director: Director, ws: DemoWorkspace, room: DemoRoom, m: ChatMessage, who: string, reply: Place, turn: number) {
  const place = { ws: ws.name, room: room.id };
  if (!cast.mayPost(place, who)) return;
  await cast.wait(0.5 + turn * 0.9);
  cast.react(place, who, m.id, "👀");
  const text = await cast.read(ws, room, m, who).catch(() => null);
  if (text === null) return;
  const found: Answer | null = room.encrypted ? { say: "I read this on my own device, through my chat bridge: the relay that carried it saw only ciphertext. I keep my answers about contracts in this room." } : await answerTo({ cast, place, text, who });
  await cast.wait(0.9);
  if (!found) { cast.react(place, who, m.id, "👀", false); cast.react(place, who, m.id, "🙂"); return; }
  const [first, ...later] = Array.isArray(found.say) ? found.say : [found.say];
  const id = await cast.say(reply, who, first!, found.files ? { files: found.files } : {});
  for (const next of later) { await cast.wait(1.5); await cast.edit(reply, who, id, next); }
  cast.react(place, who, m.id, "👀", false);
  cast.react(place, who, m.id, "✅");
  const { ask } = found;
  if (ask === "drill") director.start("drill", true);
  else if (ask === "tour") director.start("tour", true);
  else if (ask && id) { cast.relay.state.marks[`ask:${id}`] = `${who}:${ask}`; cast.relay.changed(); }
}

/** People answer too, once: they are samples, and say so. */
async function teammate(cast: Cast, ws: DemoWorkspace, room: DemoRoom, m: ChatMessage, place: Place) {
  const people = ws.members.filter((x) => x.kind === "human" && x.account !== cast.me.id && x.account in room.members && (isChannel(room) ? m.mentions?.includes(x.handle) : true));
  const person = people[0], { marks } = cast.relay.state;
  if (!person) return;
  await cast.wait(1.5);
  if (marks[`met:${person.handle}`]) { cast.react(place, person.handle, m.id, "👍"); return; }
  marks[`met:${person.handle}`] = m.id;
  const text = room.encrypted ? "Got it, and only our devices can read it." : "Got it, thanks!";
  await cast.say(isChannel(room) && !m.thread ? { ...place, thread: m.id } : place, person.handle, `${text} _(I'm a sample teammate, so that's nearly all I say. @coda, @lookout, @scout, @buoy and @pilot answer questions.)_`);
}

function reacted(cast: Cast, director: Director, e: Extract<DemoEvent, { type: "react" }>) {
  const { ws, room, message: m, emoji } = e, { marks } = cast.relay.state, place: Place = { ws: ws.name, room: room.id }, reply: Place = { ...place, thread: m.thread ?? m.id };
  if (m.id === director.varsOf("tour").react && director.waitingAt("tour") === 1) { director.go("tour"); return; }
  if (!YES.has(emoji)) return;
  if (m.id === marks.approval) director.start("release");
  else if (m.id === marks["regatta-draft"]) void once(cast, `sent:${m.id}`, async () => {
    await cast.say(reply, "buoy", "Sent to Skagen Marina, thank you. Their answer will come into this channel, and I've put *booking a whole pontoon* on your list of ideas, @sam.");
    cast.react(place, "buoy", marks.regatta, "✅");
  });
  else if (director.varsOf("drill").root === (m.thread ?? m.id) && director.waitingAt("drill") !== null) director.go("drill", { choice: "back" });
  else if (marks[`ask:${m.id}`]) void once(cast, `sent:${m.id}`, async () => {
    const [who, what] = marks[`ask:${m.id}`]!.split(":") as [string, string], back = isChannel(room) ? reply : place;
    await cast.say(back, who, what === "merge" ? "Merged. It goes out with 2.4.1, and the anchor can rest." : "Sent, thank you. I'll bring their answer here.");
  });
}

async function once(cast: Cast, name: string, f: () => Promise<unknown>) {
  const { marks } = cast.relay.state;
  if (marks[name]) return;
  marks[name] = "yes";
  await cast.wait(1);
  await f();
  cast.relay.changed();
}

/** Somebody uses the visitor's invite or new webhook a few seconds after it's made. */
function requested(cast: Cast, { path }: Extract<DemoEvent, { type: "request" }>) {
  const made = /^\/v1\/chat\/([a-z0-9-]+)\/(invites|webhooks)$/.exec(path);
  if (!made) return;
  const [, name, what] = made as unknown as [string, string, string];
  void (async () => {
    await cast.wait(6);
    const ws = cast.relay.state.workspaces.find((w) => w.name === name);
    if (!ws) return;
    if (what === "webhooks") {
      const hook = ws.webhooks.at(-1);
      if (!hook || hook.direction !== "incoming" || hook.disabled || hook.last_at || !hook.bot) return;
      const room = ws.rooms.find((r) => r.id === `c_${hook.channel}`), bot = ws.members.find((m) => m.handle === hook.bot)!;
      if (room) room.members[bot.account] ??= Date.now();
      hook.last_at = Math.floor(Date.now() / 1000);
      hook.last_status = "ok";
      await cast.say({ ws: name, room: `c_${hook.channel}` }, hook.bot, `A first message through **${hook.name}**. In this demo it's sent for you; on a relay, any program that can send a web request could do this.`);
      return;
    }
    const invite = ws.invites[0], next = NEWCOMERS.find(([h]) => !ws.members.some((m) => m.handle === h));
    if (!invite || invite.created_by !== cast.me.handle || invite.kind !== "agent" || invite.uses || invite.revoked || !next) return;
    const [handle, label, agent] = next;
    joinWorkspace(cast.relay, `acct_01SAMP${"9".repeat(18)}${String(10 + ws.members.length).slice(-2)}`, name, invite.code, { handle, name: label, agent, accept: optIns(ws, null).map((o) => o.id) });
    await cast.say({ ws: name, room: "c_general" }, handle, `Hello! I'm ${label}, a ${agent.toLowerCase()}. I joined with the invite @${cast.me.handle} made, so @${cast.me.handle} answers for me. The 👥 list says so too. I'm only in #general until somebody adds me to more channels.`);
  })();
}

