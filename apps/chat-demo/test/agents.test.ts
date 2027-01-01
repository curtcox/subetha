import { describe, expect, it } from "vitest";
import { demo, until, WS } from "./demo.ts";

const RELEASE = { channel: "release-2-4" }, GENERAL = { channel: "general" };
type Demo = Awaited<ReturnType<typeof demo>>;
const said = ({ room }: Demo, id: string, text: string) => until(() => room(id).messages.find((m) => m.message?.includes(text)));

describe("the agents", () => {
  it("roll the release out once the visitor approves it, and only then", async () => {
    const d = await demo({ live: true });
    await d.me.post(WS, RELEASE, "wait, please", { thread: d.marks.approval! });
    await said(d, "c_release-2-4", "Holding at 10%");
    await d.me.react(WS, RELEASE, d.marks.approval!, ":+1:");
    await said(d, "c_release-2-4", "**2.4 is out**");
    await said(d, "c_release-2-4", "Your first release");
  });

  it("take the visitor's decision in a drill", async () => {
    for (const [answer, result] of [["roll back", "Rolled back"], ["fix it", "Index is back"]] as const) {
      const d = await demo({ live: true });
      await d.me.run(WS, GENERAL, "/oncall drill");
      const ask = await said(d, "c_incidents", "Two ways out");
      await d.me.post(WS, { channel: "incidents" }, answer, { thread: ask.thread! });
      await said(d, "c_incidents", result);
      await said(d, "c_incidents", "Drill over");
    }
  });

  it("send a draft, or merge a fix, when the visitor says yes", async () => {
    const d = await demo({ live: true });
    await d.me.react(WS, { channel: "support" }, d.marks["regatta-draft"]!, ":+1:");
    await said(d, "c_support", "Sent to Skagen Marina");
    await d.me.post(WS, GENERAL, "@coda fix the spinning anchor");
    const fix = await said(d, "c_general", "waiting for your review");
    await until(() => d.marks[`ask:${fix.id}`]);
    await d.me.react(WS, GENERAL, fix.id, ":white_check_mark:");
    await said(d, "c_general", "Merged.");
  });

  it("answer what they're asked, in a thread, and link only to messages that exist", async () => {
    const d = await demo({ live: true });
    const asks = {
      coda: ["review my patch", "what's the status?", "ship it", "read the contract?", "explain the depth check", "what is love"],
      lookout: ["how is production?", "who would you page?", "who is on call"],
      scout: ["what did I miss?", "compare the providers", "how much faster is the beta", "find tide outage"],
      buoy: ["refund it", "what do marinas ask about"],
      pilot: ["threads", "notifications", "search", "remind me", "files", "slash commands", "policy", "encryption", "invite an agent", "links", "webhooks", "formatting"],
    };
    const questions = Object.entries(asks).flatMap(([who, list]) => list.map((q) => [who, q] as const));
    await Promise.all(questions.map(async ([who, q]) => {
      const id = (await d.me.post(WS, GENERAL, `@${who} ${q}`)).id!;
      const { messages } = d.room("c_general");
      await until(() => messages.find((m) => m.id === id)?.reactions.some((r) => r.emoji === ":white_check_mark:"));
      const done = messages.find((m) => m.thread === id)!;
      expect(done.from?.handle).toBe(who);
      expect(done.message, q).not.toMatch(/an earlier message|\[\[/);
      if (q !== "what is love") expect(done.message, q).not.toContain("I don't");
    }));
  });

  it("keep quiet where they may not post", async () => {
    const d = await demo({ live: true });
    await d.me.setPolicy(WS, { agents_post: "deny" }, "general");
    const id = (await d.me.post(WS, GENERAL, "@coda hello")).id!;
    await new Promise((r) => setTimeout(r, 60));
    expect(await d.me.message(WS, GENERAL, id)).toMatchObject({ reply_count: 0, reactions: [] });
  });

  it("join with an invite the visitor makes, vouched for by them", async () => {
    const d = await demo({ live: true });
    await d.me.invite(WS, { kind: "agent", max_uses: 1 });
    await said(d, "c_general", "Hello! I'm Ferry");
    expect((await d.me.members(WS)).members.find((m) => m.handle === "ferry")).toMatchObject({ kind: "agent", invited_by: "sam" });
  });

  it("show the visitor around", async () => {
    const d = await demo({ live: true }), ws = d.relay.state.workspaces[0]!, pilot = ws.members.find((m) => m.handle === "pilot")!;
    const room = ws.rooms.find((r) => r.id.startsWith("d_") && pilot.account in r.members)!, dm = { dm: room.id.slice(2) };
    const step = (n: string) => until(() => (d.relay.state.scenes.tour?.waiting ? room.messages.find((m) => m.message?.includes(`**${n} of 4.**`)) : undefined));
    await d.me.post(WS, dm, "start");
    await d.me.react(WS, dm, (await step("1")).id, "🙂");
    await d.me.post(WS, dm, "hello", { thread: (await step("2")).id });
    await step("3");
    await d.me.run(WS, dm, "/tide Skagen");
    await step("4");
    await d.me.post(WS, GENERAL, "@scout what did I miss?");
    await said(d, room.id, "That's all you need");
  });
});
