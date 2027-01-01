// End-to-end encrypted rooms over REST (spec/chat.md §5.1): a member's chat devices, and the
// room keys members seal to each other's devices. The relay stores sealed keys it can't open.
import type { Hono } from "hono";
import { workspaceStub, MAX_ROOM_KEYS_PER_REQUEST } from "./durable.ts";
import { ApiError, unwrap } from "../errors.ts";
import { meterApiRequest } from "../keys.ts";
import type { PriceSku } from "../price-table.ts";
import { body, requireReader, roomTopic, wsParam } from "./route-helpers.ts";
import type { C, PrincipalFn, Vars } from "../http.ts";

/** Room keys one `chat_setup` covers. */
const KEYS_PER_SETUP = 5;

export function registerE2eeRoutes(app: Hono<Vars>, principal: PrincipalFn) {
  const member = async (c: C, sku?: PriceSku, quantity?: number) => {
    const p = await principal(c);
    const id = requireReader(p, wsParam(c));
    await meterApiRequest(c.env, id, p, "chat", sku, quantity);
    return id;
  };
  const ws = (c: C) => workspaceStub(c.env, wsParam(c));
  const room = (c: C) => { const t = roomTopic(c, wsParam(c)); return t.slice(t.indexOf("/") + 1); };

  app.get("/v1/chat/:ws/me/devices", async (c) => {
    const id = await member(c);
    return c.json({ devices: unwrap(await ws(c).listChatDevices(id)) });
  });
  app.put("/v1/chat/:ws/me/devices/:device", async (c) => {
    const id = await member(c, "chat_change");
    const b = await body(c);
    return c.json(unwrap(await ws(c).addChatDevice(id, { device: c.req.param("device"), proof: b.proof, name: b.name })));
  });
  app.delete("/v1/chat/:ws/me/devices/:device", async (c) => {
    const id = await member(c, "chat_change");
    return c.json(unwrap(await ws(c).removeChatDevice(id, c.req.param("device"))));
  });

  const getKeys = async (c: C) => {
    const id = await member(c);
    return c.json(unwrap(await ws(c).roomKeys(id, room(c))));
  };
  const putKeys = async (c: C) => {
    const b = await body(c);
    if (b.keys === undefined) throw new ApiError("bad_request", "keys is required");
    // Each key is 3 rows: one is a small change, then five to a setup step.
    const n = Array.isArray(b.keys) ? Math.min(b.keys.length, MAX_ROOM_KEYS_PER_REQUEST) : 1;
    const id = await (n <= 1 ? member(c, "chat_change") : member(c, "chat_setup", Math.ceil(n / KEYS_PER_SETUP)));
    return c.json(unwrap(await ws(c).putRoomKeys(id, room(c), b.keys)));
  };
  app.get("/v1/chat/:ws/channels/:c/keys", getKeys);
  app.get("/v1/chat/:ws/dms/:dm/keys", getKeys);
  app.put("/v1/chat/:ws/channels/:c/keys", putKeys);
  app.put("/v1/chat/:ws/dms/:dm/keys", putKeys);

  /** Hash-chained key transparency log for the workspace (device registrations, removals, key rotations). */
  app.get("/v1/chat/:ws/e2ee/log", async (c) => {
    const id = await member(c);
    const after = Number(c.req.query("after") ?? "0");
    const limit = Number(c.req.query("limit") ?? "200");
    if (!Number.isInteger(after) || after < 0) throw new ApiError("bad_request", "after must be a non-negative integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ApiError("bad_request", "limit must be 1–500");
    return c.json(unwrap(await ws(c).keyLog(id, after, limit)));
  });
}
