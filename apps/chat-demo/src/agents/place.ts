import { bareName, isChannel, type DemoState } from "../relay/state.ts";

/** A reference to a sample message by its mark (story/teller.ts), as people write one: `#channel/ID`. */
export function chatOf(state: DemoState, ws: string, mark: string): string | null {
  const id = state.marks[mark], room = id ? state.workspaces.find((w) => w.name === ws)?.rooms.find((r) => r.messages.some((m) => m.id === id)) : undefined;
  return room && isChannel(room) ? `#${bareName(room.id)}/${id}` : null;
}
