// Direct messages, private rooms, and the other workspaces. DMs are keyed by who is in them, and
// become rooms when the demo starts.
import type { Line, Script } from "./teller.ts";

export const DMS: Record<string, Line[]> = {
  coda: [
    { at: "1d 11:05", by: "sam", text: "What's a \"depth check\", in plain words?" },
    { at: "+1m", by: "coda", react: { "🙏": "sam" }, text: "Before we confirm a berth, we ask: will there be enough water under this boat for the whole stay? That's the harbor's charted depth, plus the lowest tide, minus the boat's draft. Less than 30 cm left, and we say no.\n\nThe code is `tides/client.ts`. Ask me to explain any line of it." },
    { at: "+3m", by: "sam", text: "Perfect. That's going into the help page." },
    { at: "48m", by: "coda", mark: "dm-coda", text: "The release notes for 2.4 are drafted, with the six times faster refill first. They're ready whenever you approve the rollout in #release-2-4.\n\nYou can give me work here too. For example: *review my patch*, *what's the status*, or *fix the spinning anchor*." },
  ],
  maya: [
    { at: "2d 08:40", by: "maya", text: "So glad you're here! Your first week in three lines: get to know everyone, approve the 2.4 rollout, and tell me what confuses you while it still does." },
    { at: "+6m", by: "sam", react: { "😄": "maya" }, text: "I've started a list. The list is called \"anchors\"." },
    { at: "70m", by: "maya", text: "I'm at the dentist for the next two hours. You don't need me for the release: @lookout has the numbers, and you decide. If something looks wrong, say stop and it stops." },
  ],
  lookout: [
    { at: "1d 17:05", by: "lookout", text: "Hi @sam. You can ask me how production is doing at any time. Want to see what an incident looks like before there is one? Say *drill*, or run `/oncall drill`. Nobody gets paged." },
  ],
  pilot: [
    { at: "1d 09:10", by: "pilot", text: "Hi @sam, I'm the guide to this workspace. Ask me how anything works: threads, search, encryption, or how to add an agent." },
  ],
  "leo priya": [
    { at: "1d 15:30", by: "priya", text: "For the demo tomorrow: I show the offer, @leo shows what happens behind it, and @sam says why we built it?" },
    { at: "+3m", by: "leo", react: { "👍": "priya sam" }, text: "Works for me. Ten minutes in total." },
  ],
};

export const PRIVATE: Script = {
  c_leads: [
    { at: "3d 15:00", by: "maya", text: "Agents cost us $312 last month, under the limit of $400. Each has a daily cap of its own, so a bad day can't become a bad month." },
    { at: "+5m", by: "tomas", react: { "👍": "maya" }, text: "@buoy saved me about 20 hours. I read every draft, and I now change perhaps one in ten." },
    { at: "1d 09:30", by: "maya", text: "@sam is in this channel now. No agents are in here, by choice: it's where we talk about people." },
  ],
};

/** Encrypted on the members' own devices as the demo starts. */
export const SEALED: Script = {
  c_contracts: [
    { at: "2d 14:00", by: "maya", mark: "sealed", text: "This channel is end-to-end encrypted. We write about agreements here, and only the devices of its members can read it." },
    { at: "+4m", by: "tomas", mark: "renewal", text: "Porto Largo wants to renew for two years if the price stays at **$240 a month**." },
    { at: "+2m", by: "scout", under: "renewal", text: "I read this through my chat bridge. Their use grew 18% this year, and the same plan costs $260 for new marinas. Two fixed years give up about $480 and keep our largest harbor." },
    { at: "+9m", by: "maya", under: "renewal", text: "Worth it. Say yes." },
    { at: "1d 16:55", by: "maya", text: "Welcome, @sam. Ask anything about our contracts here. Nothing in this room reaches the search index, a feed or a link preview." },
  ],
};

export const GUILD: Script = {
  c_general: [
    { at: "3d 10:00", by: "ines", text: "Spring meeting is on the 14th in Porto Largo. Bring your strangest berth." },
    { at: "1d 12:00", by: "ines", react: { "👋": "olu almanac" }, text: "Welcome @sam from Tidepool! Sam's team makes the waitlist that finally stopped my phone from ringing." },
    { at: "+20m", by: "olu", text: "Then I have questions about pontoons." },
  ],
  c_tides: [
    { at: "2d 09:00", by: "almanac", react: { "🌊": "ines" }, text: "Spring tide this weekend: up to 40 cm above the tables at exposed gauges. I post here when a gauge differs from its table by more than 25 cm." },
    { at: "1d 08:10", by: "olu", mark: "guild-gauge", text: "Our gauge was down for an hour during the NorthSea outage last week. Did anyone else see that?" },
    { at: "+3m", by: "almanac", under: "guild-gauge", text: "Yes: 11 harbors, all on the same provider. Two used their printed tables and lost nothing." },
  ],
};

export const OPEN: Script = {
  c_general: [
    { at: "4d 11:00", by: "noor", text: "Welcome to Open Tides! Every number here was measured by somebody with a stick, a boat and some patience." },
    { at: "1d 13:00", by: "noor", react: { "🎉": "gauge" }, text: "We passed 300 gauges today." },
  ],
  c_gauges: [
    { at: "2d 10:00", by: "gauge", text: "Hanko has two gauges 300 m apart, and they differ by 6 cm. The eastern one was cleaned in May and agrees with the harbor's own. I'd trust that one." },
  ],
};
