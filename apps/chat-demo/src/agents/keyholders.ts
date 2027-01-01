// Gives the visitor's browser the keys of encrypted rooms, as another member's device does when it
// next opens the room. The keys stay with the members: the demo's relay only passes sealed copies on.
import type { DemoRelay } from "../relay/relay.ts";
import { chatRoom, roomIdOf } from "../relay/state.ts";
import { deviceOf, keyHolders } from "../story/seed.ts";
import type { Cast } from "./cast.ts";

export function shareKeys(relay: DemoRelay, cast: Cast) {
  const sharing = new Set<string>();
  relay.watch((e) => {
    if (e.type !== "request" || e.method !== "GET" || e.account !== relay.state.me.id) return;
    const asked = /^\/v1\/chat\/([a-z0-9-]+)\/(channels|dms)\/([^/]+)\/keys$/.exec(e.path);
    if (!asked) return;
    const [, name, kind, id] = asked as unknown as [string, string, string, string], room = roomIdOf(kind === "dms" ? { dm: id } : { channel: id }), key = `${name}/${room}`;
    if (sharing.has(key)) return;
    sharing.add(key);
    void (async () => {
      await cast.wait(0.4);
      const ws = relay.state.workspaces.find((w) => w.name === name), at = ws?.rooms.find((r) => r.id === room);
      const mine = ws?.devices.filter((d) => d.account === relay.state.me.id) ?? [];
      if (!ws || !at || mine.every((d) => at.keys.some((k) => k.wrapped.to === d.device))) return;
      for (const handle of keyHolders(relay, ws, at.members)) if (await (await deviceOf(relay, ws, handle))?.ready(chatRoom(room))) break;
      relay.changed();
    })().catch(console.error).finally(() => sharing.delete(key));
  });
}
