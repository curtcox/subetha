// Chat abuse limits (CHAT_PLAN.md Phase 9; src/chat/limits.ts): members and bots send at a bounded
// rate per room, one message pings a bounded number of people, @channel/@here are rationed, and
// invites and DMs are capped per member per day. Refusals are 429 with Retry-After.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { Buckets, chatLimits, DEFAULT_CHAT_LIMITS } from "../src/chat/limits.ts";
import type { Env } from "../src/types.ts";
import { dbaDevice, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

type Json = Record<string, any>;
async function call(token: string, method: string, path: string, body?: unknown) {
  const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(token, { "content-type": "application/json" }), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text();
  let parsed: Json = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* not JSON */ }
  return { status: r.status, body: parsed, text, retryAfter: r.headers.get("retry-after") };
}

async function workspace(ws: string) {
  const owner = await bootstrap(ws, 5);
  expect((await call(owner.token, "POST", "/v1/chat/workspaces", {})).status).toBe(201);
  return owner;
}

describe("limits", () => {
  it("come from Worker variables, defaults otherwise", () => {
    expect(chatLimits({} as Env)).toEqual(DEFAULT_CHAT_LIMITS);
    expect(chatLimits({ CHAT_RATE_PER_MIN: "5", CHAT_MAX_MENTIONS: "x", CHAT_DMS_PER_DAY: "0" } as unknown as Env)).toMatchObject({ humanPerMin: 5, maxMentions: 50, dmsPerDay: 100 });
    // The test Worker raises only the human burst.
    expect(chatLimits(env as unknown as Env)).toMatchObject({ humanBurst: 200, botBurst: DEFAULT_CHAT_LIMITS.botBurst });
  });

  it("token buckets refill over time and say when to retry", () => {
    const b = new Buckets();
    const perMs = 60 / 60_000; // 60 a minute
    for (let i = 0; i < 3; i++) expect(b.take("k", perMs, 3, 0).ok).toBe(true);
    expect(b.take("k", perMs, 3, 0)).toEqual({ ok: false, retryAfterS: 1 });
    expect(b.take("k", perMs, 3, 1000).ok).toBe(true);
    expect(b.take("other", perMs, 3, 1000).ok).toBe(true);
  });

  it("a bot sends at most its burst at once in a room, and is told when to retry", async () => {
    const owner = await workspace("lim1");
    const inv = await call(owner.token, "POST", "/v1/chat/lim1/invites", { role: "bot" });
    const bot = await bootstrap("lim1-bot", 5);
    expect((await call(bot.token, "POST", "/v1/chat/lim1/join", { code: inv.body.code, handle: "robo" })).status).toBe(201);
    const burst = DEFAULT_CHAT_LIMITS.botBurst;
    // Hold the clock still so the bucket can't refill however slowly the runner posts.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    let r: Awaited<ReturnType<typeof call>>;
    try {
      for (let i = 0; i < burst; i++) {
        const sent = await call(bot.token, "POST", "/v1/chat/lim1/channels/general/messages", { message: `status ${i}` });
        expect(sent.status, sent.text).toBe(200);
      }
      r = await call(bot.token, "POST", "/v1/chat/lim1/channels/general/messages", { message: "one too many" });
    } finally {
      vi.useRealTimers();
    }
    expect(r.status).toBe(429);
    expect(r.body.error).toBe("rate_limited");
    expect(r.body.message).toContain(`${DEFAULT_CHAT_LIMITS.botPerMin} events a minute`);
    expect(Number(r.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(r.body.retry_after_s).toBe(Number(r.retryAfter));
    // A dry run isn't counted; people in the room aren't held up by the bot.
    expect((await call(owner.token, "POST", "/v1/chat/lim1/channels/general/messages", { message: "still here" })).status).toBe(200);
  });

  it("caps mentions per message and @channel/@here per hour", async () => {
    const owner = await workspace("lim2");
    const many = Array.from({ length: DEFAULT_CHAT_LIMITS.maxMentions + 1 }, (_, i) => `@person${i}`).join(" ");
    const r = await call(owner.token, "POST", "/v1/chat/lim2/channels/general/messages", { message: many });
    expect(r.status).toBe(400);
    expect(r.body.message).toContain(`at most ${DEFAULT_CHAT_LIMITS.maxMentions}`);
    for (let i = 0; i < DEFAULT_CHAT_LIMITS.broadPerHour; i++) {
      const ok = await call(owner.token, "POST", "/v1/chat/lim2/channels/general/messages", { message: `@here round ${i}` });
      expect(ok.status, ok.text).toBe(200);
    }
    const broad = await call(owner.token, "POST", "/v1/chat/lim2/channels/general/messages", { message: "@channel again" });
    expect(broad.status).toBe(429);
    expect(broad.body.message).toContain("@channel, @here and @everyone");
    // Plain messages still go.
    expect((await call(owner.token, "POST", "/v1/chat/lim2/channels/general/messages", { message: "plain" })).status).toBe(200);
  });

  it("caps invites per member per day", async () => {
    const owner = await workspace("lim3");
    for (let i = 0; i < DEFAULT_CHAT_LIMITS.invitesPerDay; i++) expect((await call(owner.token, "POST", "/v1/chat/lim3/invites", {})).status).toBe(201);
    const r = await call(owner.token, "POST", "/v1/chat/lim3/invites", {});
    expect(r.status).toBe(429);
    expect(r.body.message).toContain(`${DEFAULT_CHAT_LIMITS.invitesPerDay} invites a day`);
  });

  it("enforces per-bot rate limits and supports bots backed by DBA devices", async () => {
    const owner = await workspace("lim4");
    const dbaAccount = await linkDba(owner.account_id);
    const dev = await dbaDevice(dbaAccount);

    // Register the DBA device as a chat bot with a tight per-bot rate limit (2/min, burst 2).
    const created = await call(owner.token, "POST", "/v1/chat/lim4/bots", {
      handle: "deploybot",
      dba_device_id: dev.deviceId,
      name: "Deploy Bot",
      rate_per_min: 2,
      burst: 2,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ handle: "deploybot", role: "bot", kind: "bot", rate_per_min: 2, burst: 2 });

    // The DBA device authenticates and posts as @deploybot (kind: "bot"), NOT as the owner.
    const postAsBot = async (msg: string) => {
      const url = `${BASE}/v1/chat/lim4/channels/general/messages`;
      const r = await SELF.fetch(url, {
        method: "POST",
        headers: { ...(await dev.headers("POST", url)), "content-type": "application/json" },
        body: JSON.stringify({ message: msg }),
      });
      return { status: r.status, body: (await r.json()) as Json };
    };

    const p1 = await postAsBot("deploy 1");
    expect(p1.status).toBe(200);
    expect(p1.body).toMatchObject({ from: { handle: "deploybot", kind: "bot", name: "Deploy Bot" } });
    expect((await postAsBot("deploy 2")).status).toBe(200);
    // Third message hits the per-bot burst limit of 2 (much tighter than default botBurst = 10).
    const p3 = await postAsBot("deploy 3");
    expect(p3.status).toBe(429);
    expect(p3.body.message).toContain("2 events a minute");

    // Admin can adjust per-bot limits via PATCH /members/:handle.
    const bumped = await call(owner.token, "PATCH", "/v1/chat/lim4/members/deploybot", { rate_per_min: 60, burst: 20 });
    expect(bumped.status).toBe(200);
    expect(bumped.body).toMatchObject({ rate_per_min: 60, burst: 20 });

    // Revoking the DBA device immediately stops the bot.
    await dev.revoke();
    expect((await postAsBot("after revoke")).status).toBe(401);
  });
});
