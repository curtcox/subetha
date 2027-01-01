import { verifyKeyLog } from "@subetha/sdk/chat";
import type { Envelope } from "@subetha/sdk";
import { describe, expect, it } from "vitest";
import { tick } from "../src/relay/attention.ts";
import { clientOf, demoFetch } from "../src/relay/network.ts";
import { demo, until, WS } from "./demo.ts";

const GENERAL = { channel: "general" }, CONTRACTS = { channel: "contracts" };

describe("the relay in the page", () => {
  it("keeps the relay's rules for messages", async () => {
    const { relay, me, marks } = await demo();
    const sent = { id: (await me.post(WS, GENERAL, "hello **all**")).id! };
    await me.edit(WS, GENERAL, sent.id, "hello again");
    expect((await me.message(WS, GENERAL, sent.id)).message).toBe("hello again");
    await expect(me.edit(WS, GENERAL, marks.welcome!, "mine now")).rejects.toMatchObject({ code: "forbidden" });
    const priya = clientOf(relay, relay.state.workspaces[0]!.members.find((m) => m.handle === "priya")!.account);
    await expect(priya.history(WS, { channel: "leads" })).rejects.toMatchObject({ code: "not_found" });
    await expect(me.post(WS, { channel: "random" }, "not in here")).rejects.toMatchObject({ code: "forbidden" });
    await me.delete(WS, GENERAL, sent.id);
    expect(await me.message(WS, GENERAL, sent.id)).toMatchObject({ deleted_by: "sam" });
  });

  it("counts a reaction once however it's written", async () => {
    const { me, marks } = await demo();
    await me.react(WS, GENERAL, marks.roster!, "👍");
    await me.react(WS, GENERAL, marks.roster!, ":+1:");
    expect((await me.message(WS, GENERAL, marks.roster!)).reactions).toEqual([expect.objectContaining({ count: 5 })]);
  });

  it("tells the visitor about a mention, until they read it", async () => {
    const { relay, me, room } = await demo(), heard: Envelope[] = [];
    const { inbox } = await me.unreads(WS);
    relay.listen(inbox, (e) => heard.push(e));
    const ws = relay.state.workspaces[0]!, { message } = relay.post(ws, room("c_general"), ws.members.find((m) => m.handle === "leo")!, { message: "@sam have a look" });
    expect(heard.map((e) => e.chat?.reason)).toEqual(["mention"]);
    const general = async () => (await me.unreads(WS)).rooms.find((r) => r.channel === "general")!;
    expect((await general()).mentions).toBe(1);
    await me.markRead(WS, GENERAL, message.id);
    expect(await general()).toMatchObject({ mentions: 0, unread: 0 });
  });

  it("reminds, and sends what was scheduled", async () => {
    const { relay, me, room } = await demo(), heard: Envelope[] = [];
    const { inbox } = await me.unreads(WS);
    relay.listen(inbox, (e) => heard.push(e));
    await me.run(WS, GENERAL, "/remind in 5 minutes stretch");
    const ws = relay.state.workspaces[0]!;
    for (const x of [...ws.reminders, ...ws.scheduled]) x.at = 1;
    tick(relay);
    expect(heard.map((e) => e.message)).toContain("stretch");
    expect(room("c_general").messages.at(-1)?.message).toContain("release notes are out");
  });

  it("refuses agents where the policy does, and asks for consent to join #on-call", async () => {
    const { relay, me, room } = await demo(), ws = relay.state.workspaces[0]!, buoy = ws.members.find((m) => m.handle === "buoy")!;
    await me.setPolicy(WS, { agents_post: "deny" }, "support");
    expect(() => relay.post(ws, room("c_support"), buoy, { message: "hello?" })).toThrow(expect.objectContaining({ code: "mechanism_off" }));
    expect(room("c_support").messages.at(-1)?.message).toBe("@sam set AI agents may post (agents_post) to deny in this channel.");
    await expect(me.addToChannel(WS, "on-call")).rejects.toMatchObject({ code: "consent_required" });
    await me.addToChannel(WS, "on-call", undefined, { accept: ["paid_escalation"] });
    expect((await me.channel(WS, "on-call")).member).toBe(true);
  });

  it("searches by words, filters and meaning, and never in encrypted rooms", async () => {
    const { me } = await demo();
    const from = (await me.search(WS, "from:@scout has:file")).results;
    expect(from.length).toBeGreaterThan(1);
    expect(from.every((r) => r.from.handle === "scout")).toBe(true);
    expect((await me.search(WS, "outage", { sort: "semantic" })).results.some((r) => r.channel === "incidents")).toBe(true);
    expect((await me.search(WS, "renewal")).results).toEqual([]);
    const all = await me.searchAll("NorthSea");
    expect(new Set(all.results.map((r) => r.workspace))).toEqual(new Set(["tidepool", "harbor-guild"]));
  });

  it("answers built-in commands", async () => {
    const { me } = await demo();
    for (const [line, says] of [["/help", "/deploy"], ["/policy", "Off:"], ["/emoji", ":moored:"], ["/search tide", "**Search: tide**"]] as const) expect((await me.run(WS, GENERAL, line)).ephemeral).toContain(says);
    expect((await me.run(WS, { channel: "research" }, "/ask how much does a second provider cost")).ephemeral).toContain("no model");
    await expect(me.run(WS, GENERAL, "/ask anything")).rejects.toMatchObject({ code: "mechanism_off" });
    expect((await me.run(WS, GENERAL, "/dm @leo hi")).dm?.members).toContain("leo");
  });

  it("joins another workspace with the invite link in #general", async () => {
    const { relay, me, marks } = await demo();
    const text = (await me.message(WS, GENERAL, marks["open-tides"]!)).message!, url = /https:\S+/.exec(text)![0];
    const fetched = demoFetch(relay), preview = await (await fetched(`${url}?format=json`)).json() as { workspace: string };
    expect(preview.workspace).toBe("open-tides");
    await me.join("open-tides", url.split("/").at(-1)!);
    expect((await me.workspaces()).workspaces.map((w) => w.workspace)).toContain("open-tides");
  });

  it("makes no request to anywhere else", async () => {
    const { relay } = await demo();
    await expect(demoFetch(relay)("https://example.com/")).rejects.toThrow("makes no requests");
  });
});

describe("encrypted rooms", () => {
  it("hold only ciphertext, and open on the visitor's device once a member's device shares the key", async () => {
    const { relay, me, device, room } = await demo({ live: true }), mine = await device();
    expect(JSON.stringify(room("c_contracts").messages)).not.toContain("Porto Largo");
    await mine.register("My browser");
    await until(async () => (await mine.ready(CONTRACTS)));
    const { messages } = await me.history(WS, CONTRACTS);
    const open = await mine.decrypt(CONTRACTS, messages);
    expect(open.map((m) => m.message).join()).toContain("Porto Largo wants to renew");
    expect(open.some((m) => m.undecryptable)).toBe(false);

    const { entries } = await me.keyLog(WS);
    expect(await verifyKeyLog(entries)).toMatchObject({ ok: true });

    // Scout reads the question through its bridge, and its answer arrives live and sealed.
    const live: Envelope[] = [];
    relay.listen("@tidepool/c_contracts", (e) => live.push(structuredClone(e)));
    await mine.post(CONTRACTS, "@scout is it signed?");
    const answer = await until(() => live.find((e) => e.chat?.kind === "reply"));
    expect(answer.message).not.toContain("bridge");
    expect((await mine.decryptEnvelope(answer))?.message).toContain("chat bridge");
  });
});
