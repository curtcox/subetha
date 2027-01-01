// What each agent answers, by words in the question. These are scripts: nothing here asks a model,
// and an agent that doesn't know a question says so.
import type { ChatSearchPage } from "@subetha/sdk/chat";
import { answer } from "../relay/routes.ts";
import type { Cast, Place, Said } from "./cast.ts";

export interface Asked { cast: Cast; place: Place; text: string; who: string }
/** One message, or one that is edited as the work goes on; `ask` names what a 👍 or ✅ on it does. */
export interface Answer extends Said { say: string | string[]; ask?: string }
type Rule = [RegExp, string | Answer | ((a: Asked) => Answer | string | null | Promise<Answer | string | null>)];

const SCRIPTED = "_I'm a scripted stand-in here; in your workspace I'd be a real agent._";

/** The closest messages the agent may read, found with the same search as the app's. */
async function lookUp({ cast, place, text, who }: Asked): Promise<string> {
  const ws = cast.at(place)!.ws, account = ws.members.find((m) => m.handle === who)!.account;
  const words = text.replace(/@\S+/g, " ").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\b(find|search|look|up|for|please|can|you|me|the|a|an|when|did|we|who|said|about|what|where|was|is|have|talk|talked|discuss|discussed|decide|decided)\b/gi, " ").trim();
  if (!words) return "Tell me what to look for, for example: *find tide outage*.";
  const { results } = await answer(cast.relay, account, "GET", `/v1/chat/${ws.name}/search?sort=semantic&limit=12&q=${encodeURIComponent(words)}`) as ChatSearchPage;
  // Not the conversation with me: that is where the question is.
  const found = results.filter((r) => r.channel && r.channel !== place.room.slice(2)).slice(0, 3);
  if (!found.length) return `Nothing about *${words}* in the channels I can read. I don't see private or encrypted rooms I'm not in, so it may still exist.`;
  return [`The closest I found for *${words}*:`, ...found.map((r) => `- #${r.channel}/${r.id} by @${r.from.handle ?? "someone"}`), "", "I searched the channels I'm a member of, and nothing else."].join("\n");
}

const CODA: Rule[] = [
  [/review|patch|diff|pull request/, { say: [
    "Reading the patch…",
    "Reading the patch… running the tests…",
    `**Looks right to me.** I read \`tide-fallback.patch\` and ran its tests.
1. It uses the lowest tide of the hour, so it errs on the safe side
2. Worth doing later: keep the table in memory, it's read on every check
3. Missing: a test for a harbor that has no table

None of these stops it from shipping.`] }],
  [/anchor|\bbug|\bfix|broken|spin/, { say: [
    "Trying to see it happen…",
    "I can see it: the anchor starts over each time a tide reading arrives. Writing a fix…",
    `**Fixed, and waiting for your review.** The animation was started on every update; now it starts once.
\`\`\`diff
-useEffect(() => spin(anchor));
+useEffect(() => spin(anchor), []);
\`\`\`
One line, one new test. React with 👍 and I'll merge it.`], ask: "merge" }],
  [/status|working on|progress|busy|up to/, `Right now:
- ✅ The flaky offer test: [[flaky]]
- 🟡 Release 2.4: [[approval]]
- ⏭️ Next: OpenHarbor as second tide provider, with station numbers from @scout`],
  [/deploy|ship|release|roll ?out|production/, "I run deploys with `/deploy staging` or `/deploy production`. Sending 2.4 to everyone needs a person's yes first. That's you: [[approval]]"],
  [/encrypt|contract|private/, "I can't read encrypted rooms: I'd only see ciphertext. @scout can read #contracts, because Maya approved a chat bridge for it. See [[h-private]]"],
  [/depth|tide|explain|how does/, "A depth check adds the harbor's charted depth and the lowest tide of the stay, and takes off the boat's draft. Less than 30 cm left means no. When there's no live reading it uses the printed tables. That part is new since [[incident]]"],
];

const LOOKOUT: Rule[] = [
  [/drill|practi[cs]e|incident|simulat/, { say: "Good idea. I'm starting a drill in #incidents now. Nothing is broken and nobody gets paged. You're in the lead.", ask: "drill" }],
  [/page|wake|call|text|phone/, "I'd page whoever is on call, which is @leo until Monday: first a message here, then a text after 5 minutes unread, then a call. Reading the message stops the rest. In this demo nobody gets paged."],
  [/status|production|health|error|metric|number|how('s| is| are)|look/, `All quiet.
- **Errors:** 0 new in the last hour
- **Speed:** 95% of requests under 176 ms
- **Tide provider:** up since [[resolved]]
- **Release 2.4:** see [[approval]]`],
  [/who|on.?call/, "@leo is on call until Monday, then @maya. `/oncall` tells you any time."],
];

const SCOUT: Rule[] = [
  [/catch|summar|miss|week|happened|recap/, `**What you missed this week**
- **Incident:** tide lookups failed for an hour, no bookings lost. [[resolved]]
- **Decision:** we add OpenHarbor as second tide provider after 2.4. [[decision]]
- **Release 2.4:** at 10% of marinas, and waiting for you. [[approval]]
- **Support:** Skagen asks about booking a whole pontoon, nobody has answered yet. [[regatta]]

Each line links to where it was said, so you can check me.`],
  [/provider|openharbor|northsea|compare/, { say: "NorthSea has more frequent readings, OpenHarbor is down less often. My comparison, with what I couldn't check, is in [[providers-answer]]. The decision is in [[decision]]", files: ["tide-providers.csv"] }],
  [/refill|faster|beta|waitlist/, { say: "A cancelled berth fills up in 3 hours with 2.4, and in 19 without it. That's the median of 61 cancellations at 4 marinas, so expect it to move.", files: ["berth-refill.svg"] }],
  [/encrypt|bridge|contract/, "I read #contracts through a *chat bridge*: a device of my own that Maya approved. It's listed in the room's ⚙ with its safety number, and removing it there ends my access."],
  [/find|search|when|who|where|what|decid|look/, async (a) => ({ say: ["Searching…", await lookUp(a)] })],
];

const BUOY: Rule[] = [
  [/refund|money|pay/, "I can't make refunds, and that's on purpose: @tomas can. I can write the message that goes with one. Shall I? Say *draft*."],
  [/draft|write|answer|reply|skagen|regatta/, { say: [
    "Writing…",
    `Draft for Skagen Marina, waiting for a 👍:
> Good question, and a fun event! Booking a whole pontoon at once isn't possible yet. Until it is, we'd hold the berths for you by hand. Could you send us the dates, and the length of the longest boat?`], ask: "send" }],
  [/common|ask|week|how many|complain|customer|marina/, `This week, 38 conversations:
- 14 about waitlist offers, mostly "when do we get it?"
- 9 about the tide outage, all answered
- 6 about berth lengths, see [[length]]
- 9 others

34 were answered from the docs. 4 needed a person.`],
];

/** What the guide explains, and where the longer conversation is. */
const HOW: [RegExp, string][] = [
  [/thread|react|emoji/, "Point at a message: an emoji reacts to it, 💬 opens a thread. Use a thread for anything longer than one answer. [[h-threads]]"],
  [/notif|mute|bell|@here|quiet/, "The bell in a channel's header follows, mutes or ignores it. **Notifications** in the sidebar says where they go: email, phone, browser. [[h-notify]]"],
  [/search|find|filter/, "Type in the search box at the top of the sidebar. **By meaning** finds other words for the same thing, and **＋ Filter** narrows it down. [[h-search]]"],
  [/later|remind|schedul|save/, "🔖 on a message saves it for later, ⏰ reminds you. Or type `/remind in 20 minutes stretch`. [[h-later]]"],
  [/file|picture|image|sound|upload|attach/, "Drop a file on the composer, or paste it. 📁 in the header lists all of a channel's files. [[h-files]]"],
  [/command|slash|\/deploy/, "Type `/` to see what works in a room. `/help` explains each one. [[h-commands]]"],
  [/polic|allow|permission|stop.*agent|control|rule/, "🛡 in a channel's header shows what applies to you there, and why. You're an admin here, so you can change it: try turning **AI agents may post** off in #agents. [[h-policy]]"],
  [/encrypt|private|secret|safety/, "Private hides a channel from people outside it. Encrypted hides it from the server too. Open #contracts, then ⚙, to see each member's devices. [[h-private]]"],
  [/invite|add|join|agent|who/, "**Invite** in the sidebar makes a link. Choose *agent* and one use, then hand the link to your agent. In this demo an agent picks it up a few seconds later. [[h-agents]]"],
  [/link|bookmark|permalink/, "A message's time is its address: copy it, paste it here, and it becomes a reference. [[h-links]]"],
  [/webhook|feed|rss|integrat|connect/, "🔌 in a channel's header makes an address that other programs can post to, and feeds to read the channel elsewhere. [[h-links]]"],
  [/format|bold|markdown|code/, "`**bold**`, `_italic_`, `` `code` ``, lists, quotes and code blocks. The composer shows them as you type."],
];
const PILOT: Rule[] = [
  [/^\W*(@pilot\W*)?(yes|ok|okay|sure|start|go|tour|ready|next|show me)\b/, { say: "Here we go, four small steps.", ask: "tour" }],
  ...HOW.map(([when, say]): Rule => [when, say]),
];

/** What an agent says when no rule fits. */
const OTHERWISE: Record<string, string> = {
  coda: `I don't have an answer to that one. ${SCRIPTED} Things I can show you: *review my patch*, *fix the spinning anchor*, *what's the status*, *explain the depth check*.`,
  lookout: `I don't have an answer to that one. ${SCRIPTED} Things I can show you: *how is production*, *start a drill*, *who would you page*.`,
  scout: `I don't have an answer to that one. ${SCRIPTED} Things I can show you: *what did I miss*, *find tide outage*, *compare the providers*.`,
  buoy: `I don't have an answer to that one. ${SCRIPTED} Things I can show you: *draft an answer to Skagen*, *what do marinas ask about*.`,
  pilot: `I don't know that one. ${SCRIPTED} Ask me about threads, notifications, search, reminders, files, commands, policy, encryption, agents or webhooks. Or say *start* for a short tour.`,
};
const RULES: Record<string, Rule[]> = { coda: CODA, lookout: LOOKOUT, scout: SCOUT, buoy: BUOY, pilot: PILOT };

/** An agent's answer to a message, or null when a reaction says enough. */
export async function answerTo(a: Asked): Promise<Answer | null> {
  const text = a.text.toLowerCase().replaceAll(`@${a.who}`, " ");
  if (/^\W*(thanks?|thank you|great|perfect|nice|cool|lovely|ok|okay)\b.{0,30}$/.test(text) && a.who !== "pilot") return null;
  for (const [when, what] of RULES[a.who] ?? []) {
    if (!when.test(text)) continue;
    const found = typeof what === "function" ? await what(a) : what;
    return typeof found === "string" ? { say: found } : found;
  }
  if (/^\W*(hi|hello|hey|good (morning|afternoon|evening))\b/.test(text)) return { say: `Hello, @${a.cast.me.handle}! ${(OTHERWISE[a.who] ?? "").split(`${SCRIPTED} `)[1] ?? "I just got here. What should I work on?"}` };
  return { say: OTHERWISE[a.who] ?? `I've only just joined, so I don't know much yet. ${SCRIPTED}` };
}
