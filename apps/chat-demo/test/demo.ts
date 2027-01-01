import { ChatEncryption } from "@subetha/sdk/chat";
import { generateDeviceKey } from "@subetha/sdk";
import { bringToLife } from "../src/agents/agents.ts";
import { shareKeys } from "../src/agents/keyholders.ts";
import { clientOf } from "../src/relay/network.ts";
import { DemoRelay } from "../src/relay/relay.ts";
import { freshState } from "../src/story/seed.ts";

export const WS = "tidepool";

/** A fresh demo, with the visitor's client. With `live`, the sample members respond, at 200 times their speed. */
export async function demo(o: { live?: boolean; now?: number } = {}) {
  const relay = new DemoRelay(await freshState(o.now));
  const life = o.live ? bringToLife(relay, 5) : null;
  if (life) shareKeys(relay, life.cast);
  const me = clientOf(relay, relay.state.me.id);
  const device = async () => new ChatEncryption(me, WS, await generateDeviceKey());
  return { relay, me, device, marks: relay.state.marks, room: (id: string) => relay.state.workspaces[0]!.rooms.find((r) => r.id === id)! };
}

export async function until<T>(f: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let i = 0; i < 400; i++) {
    const found = await f();
    if (found) return found as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("it didn't happen within two seconds");
}
