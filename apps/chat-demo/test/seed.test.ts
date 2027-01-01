import { describe, expect, it } from "vitest";
import { demo } from "./demo.ts";

describe("the sample workspaces", () => {
  it("can be told at any hour and on any day, and never from the future", async () => {
    // A Friday afternoon, just after midnight on a Monday, and a Sunday.
    for (const at of ["2027-01-01T15:00:00", "2027-01-04T00:05:00", "2027-01-03T12:00:00"]) {
      const now = new Date(at).getTime(), { relay } = await demo({ now });
      for (const w of relay.state.workspaces) for (const r of w.rooms) {
        expect(r.messages.every((m) => m.time * 1000 < now)).toBe(true);
        expect(r.messages.map((m) => m.id)).toEqual(r.messages.map((m) => m.id).sort());
      }
    }
  });

  it("only refer to channels, messages and members that exist", async () => {
    const { relay } = await demo();
    for (const w of relay.state.workspaces) for (const r of w.rooms) for (const m of r.messages) {
      const text = (m.message ?? "").replace(/`[^`]*`/g, "");
      if (m.enc !== undefined) continue;
      expect(text).not.toContain("[[");
      for (const [, name, id] of text.matchAll(/(?<![\w/])#([a-z][a-z0-9-]*)(?:\/([0-9A-Z]{26}))?/g)) {
        const room = w.rooms.find((x) => x.id === `c_${name}`);
        expect(room, `#${name} in ${r.id}`).toBeTruthy();
        if (id) expect(room!.messages.some((x) => x.id === id), `#${name}/${id}`).toBe(true);
      }
      for (const h of m.mentions ?? []) expect([...w.members.map((x) => x.handle), "here", "channel"], `@${h} in ${r.id}`).toContain(h);
    }
  });

  it("greet the visitor with a few unread rooms, and fit in a browser's storage", async () => {
    const { relay, me } = await demo();
    const { rooms } = await me.unreads("tidepool");
    expect(rooms.filter((r) => r.mentions).length).toBe(4);
    expect(rooms.filter((r) => r.unread).length).toBeLessThan(8);
    expect(JSON.stringify(relay.state).length).toBeLessThan(500_000);
  });
});
