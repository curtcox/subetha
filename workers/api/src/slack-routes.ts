// Slack install, team bindings and events, and the inbound Telegram hook.
import { endpointQueries } from "./endpoint-queries.ts";
import { isTopic, MAX_MESSAGE_BYTES, ulid } from "@subetha/sdk/protocol";
import { actionPriceMicros } from "@subetha/pricing";
import { PRICES } from "./price-table.ts";
import { accountTier, audit } from "./accounts.ts";
import { actorOf, requireAdmin } from "./auth.ts";
import { randomBase32 } from "./crypto.ts";
import { accountStub } from "./durable/account.ts";
import { topicStub } from "./durable/topic.ts";
import { ApiError } from "./errors.ts";
import { verifySlackSignature } from "./delivery/slack.ts";
import { sendTelegramMessage, verifyTelegramSecret } from "./delivery/telegram.ts";
import { emitMetric, estimatedCostMicros } from "./telemetry.ts";
import { truncateUtf8 } from "./text.ts";
import { ledgerRef } from "./ledger-refs.ts";
import { type EndpointRecord, syncTopicSubscriptions } from "./endpoint-model.ts";
import type { App, PrincipalFn } from "./http.ts";
import { resolveMe } from "./me-topic.ts";

export function registerSlackRoutes(app: App, principal: PrincipalFn) {
  // ---------------- Slack ----------------
  app.get("/v1/slack/install", async (c) => {
    const accountId = requireAdmin(await principal(c));
    if (!c.env.SLACK_CLIENT_ID) throw new ApiError("provider_unavailable", "Slack app not configured");
    const state = `${accountId}.${randomBase32(10)}`;
    await c.env.CACHE.put(`slack_state:${state}`, accountId, { expirationTtl: 600 });
    // Bind the OAuth state to this browser, so an install link can't be replayed by someone else.
    c.header("set-cookie", `slack_state=${state}; Path=/v1/slack/oauth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
    const u = new URL("https://slack.com/oauth/v2/authorize");
    u.searchParams.set("client_id", c.env.SLACK_CLIENT_ID);
    u.searchParams.set("scope", "chat:write,channels:history,groups:history,channels:read");
    u.searchParams.set("redirect_uri", `${c.env.BASE_URL}/v1/slack/oauth`);
    u.searchParams.set("state", state);
    return c.json({ url: u.toString() });
  });

  app.get("/v1/slack/oauth", async (c) => {
    const state = c.req.query("state") ?? "";
    const cookie = /(?:^|;\s*)slack_state=([^;]+)/.exec(c.req.header("cookie") ?? "")?.[1];
    const accountId = await c.env.CACHE.get(`slack_state:${state}`);
    if (!accountId || cookie !== state) throw new ApiError("forbidden", "invalid or expired state; start the install from the console");
    await c.env.CACHE.delete(`slack_state:${state}`);
    const r = await fetch("https://slack.com/api/oauth.v2.access", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: c.req.query("code") ?? "", client_id: c.env.SLACK_CLIENT_ID ?? "", client_secret: c.env.SLACK_CLIENT_SECRET ?? "", redirect_uri: `${c.env.BASE_URL}/v1/slack/oauth` }).toString(),
    });
    const j = (await r.json()) as { ok: boolean; access_token?: string; team?: { id: string; name: string }; incoming_webhook?: unknown; error?: string };
    if (!j.ok || !j.access_token || !j.team) throw new ApiError("provider_unavailable", `Slack: ${j.error ?? "install failed"}`);
    await c.env.DB.prepare("INSERT INTO slack_teams (team_id, account_id, team_name, bot_token, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(team_id, account_id) DO UPDATE SET bot_token = excluded.bot_token, team_name = excluded.team_name")
      .bind(j.team.id, accountId, j.team.name, j.access_token, Date.now()).run();
    return c.redirect(`/console/#tab=endpoints&slack=installed&team=${encodeURIComponent(j.team.name)}&team_id=${encodeURIComponent(j.team.id)}`, 302);
  });

  /** Slack workspaces this account installed the app in (for binding channels). */
  app.get("/v1/slack/teams", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare("SELECT team_id, team_name, created_at FROM slack_teams WHERE account_id = ? ORDER BY created_at").bind(accountId).all<{ team_id: string; team_name: string; created_at: number }>();
    return c.json({ teams: results });
  });

  /** List Slack channel ↔ topic bindings for this account. */
  app.get("/v1/slack/bindings", async (c) => {
    const accountId = requireAdmin(await principal(c));
    const { results } = await c.env.DB.prepare(
      `SELECT b.team_id, t.team_name, b.channel, b.topic, b.endpoint_id, b.created_at
         FROM slack_bindings b LEFT JOIN slack_teams t ON t.team_id = b.team_id AND t.account_id = b.account_id
        WHERE b.account_id = ? ORDER BY b.created_at DESC`,
    ).bind(accountId).all<{ team_id: string; team_name: string | null; channel: string; topic: string; endpoint_id: string | null; created_at: number }>();
    return c.json({ bindings: results });
  });

  /** Unbind a Slack channel from its topic (and remove the outbound endpoint if one was created). */
  app.delete("/v1/slack/bindings", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const teamId = c.req.query("team_id") ?? "", channel = c.req.query("channel") ?? "";
    if (!teamId || !channel) throw new ApiError("bad_request", "team_id and channel query parameters are required");
    const row = await c.env.DB.prepare("SELECT topic, endpoint_id FROM slack_bindings WHERE team_id = ? AND channel = ? AND account_id = ?").bind(teamId, channel, accountId).first<{ topic: string; endpoint_id: string | null }>();
    if (!row) throw new ApiError("not_found");
    await c.env.DB.prepare("DELETE FROM slack_bindings WHERE team_id = ? AND channel = ? AND account_id = ?").bind(teamId, channel, accountId).run();
    if (row.endpoint_id) {
      await endpointQueries.deleteSubscriptionsByEndpoint(c.env.DB).bind(row.endpoint_id).run();
      await endpointQueries.deleteOwned(c.env.DB).bind(row.endpoint_id, accountId).run();
      await syncTopicSubscriptions(c.env, row.topic);
    }
    await audit(c.env, accountId, actorOf(p), "slack.unbind", { team_id: teamId, channel, topic: row.topic });
    return c.json({ deleted: true });
  });

  /** Bind a Slack channel to a topic: messages flow both ways (topic → channel via an endpoint; channel → topic via Events). */
  app.post("/v1/slack/bindings", async (c) => {
    const p = await principal(c);
    const accountId = requireAdmin(p);
    const body = (await c.req.json()) as { team_id?: string; channel?: string; topic?: string; inbound?: boolean; outbound?: boolean };
    body.topic = await resolveMe(c.env, p, body.topic);
    if (!body.topic || !isTopic(body.topic) || !body.channel || !/^[CG][A-Z0-9]{6,}$/.test(body.channel)) throw new ApiError("bad_request", "team_id, channel (C…), and topic are required");
    const team = await c.env.DB.prepare("SELECT bot_token FROM slack_teams WHERE team_id = ? AND account_id = ?").bind(body.team_id ?? "", accountId).first<{ bot_token: string }>();
    if (!team) throw new ApiError("not_found", "install the Slack app for this team first");
    const meta = await topicStub(c.env, body.topic).getMeta();
    if (!meta || meta.owner !== accountId) throw new ApiError("forbidden", "you must own the topic");
    const existing = await c.env.DB.prepare("SELECT account_id, topic, endpoint_id FROM slack_bindings WHERE team_id = ? AND channel = ?")
      .bind(body.team_id, body.channel).first<{ account_id: string; topic: string; endpoint_id: string | null }>();
    if (existing && existing.account_id !== accountId) throw new ApiError("conflict", "this channel is bound by another account");
    if (existing?.endpoint_id) {
      await endpointQueries.deleteSubscriptionsByEndpoint(c.env.DB).bind(existing.endpoint_id).run();
      await endpointQueries.deleteOwned(c.env.DB).bind(existing.endpoint_id, accountId).run();
      await syncTopicSubscriptions(c.env, existing.topic);
    }
    let endpointId: string | null = null;
    if (body.outbound !== false) {
      endpointId = `ep_${ulid()}`;
      await endpointQueries.insertSlack(c.env.DB)
        .bind(endpointId, accountId, body.channel, JSON.stringify({ bot_token: team.bot_token, team_id: body.team_id }), Date.now(), Date.now()).run();
      await endpointQueries.insertSlackSubscription(c.env.DB).bind(`sub_${ulid()}`, body.topic, endpointId, Date.now()).run();
      await syncTopicSubscriptions(c.env, body.topic);
    }
    if (body.inbound !== false) {
      await c.env.DB.prepare("INSERT OR REPLACE INTO slack_bindings (team_id, channel, topic, account_id, endpoint_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(body.team_id, body.channel, body.topic, accountId, endpointId, Date.now()).run();
    } else if (existing) {
      await c.env.DB.prepare("DELETE FROM slack_bindings WHERE team_id = ? AND channel = ? AND account_id = ?").bind(body.team_id, body.channel, accountId).run();
    }
    await audit(c.env, accountId, actorOf(p), "slack.bind", { team_id: body.team_id, channel: body.channel, topic: body.topic, endpoint_id: endpointId, inbound: body.inbound !== false, outbound: body.outbound !== false });
    return c.json({ bound: true, endpoint_id: endpointId }, 201);
  });

  app.post("/v1/hooks/slack/events", async (c) => {
    const raw = await c.req.text();
    if (!c.env.SLACK_SIGNING_SECRET || !(await verifySlackSignature(c.env.SLACK_SIGNING_SECRET, raw, c.req.header("x-slack-request-timestamp") ?? null, c.req.header("x-slack-signature") ?? null))) throw new ApiError("unauthorized", "bad Slack signature");
    const evt = JSON.parse(raw) as { type: string; challenge?: string; team_id?: string; event_id?: string; event?: { type: string; subtype?: string; bot_id?: string; channel?: string; text?: string; user?: string } };
    if (evt.type === "url_verification") return c.json({ challenge: evt.challenge });
    const e = evt.event;
    const text = e?.text;
    if (evt.type !== "event_callback" || !e || e.type !== "message" || e.subtype || e.bot_id || !text) return c.json({ ok: true });
    const binding = await c.env.DB.prepare("SELECT topic, account_id FROM slack_bindings WHERE team_id = ? AND channel = ?").bind(evt.team_id ?? "", e.channel ?? "").first<{ topic: string; account_id: string }>();
    if (!binding) return c.json({ ok: true });
    c.executionCtx.waitUntil((async () => {
      const r = await topicStub(c.env, binding.topic).publish({
        envelope: { topic: binding.topic, message: truncateUtf8(text, MAX_MESSAGE_BYTES), tags: ["slack"], slack_user: e.user } as never,
        caller: { accountId: binding.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
        autoCreateOwner: null, idempotencyKey: `slack:${evt.event_id}`, bodyHash: evt.event_id ?? "", dryRun: false,
        // Don't echo the message back into the channel it came from.
        route: { mode: "any", maxCost: null, deny: ["slack"], allow: null },
      });
      if (!r.ok) console.warn("slack inbound publish failed", r.error);
    })());
    return c.json({ ok: true });
  });

  app.post("/v1/hooks/telegram", async (c) => {
    if (!verifyTelegramSecret(c.env.TELEGRAM_WEBHOOK_SECRET, c.req.header("x-telegram-bot-api-secret-token") ?? null)) {
      throw new ApiError("unauthorized", "bad Telegram webhook secret");
    }
    const upd = (await c.req.json()) as {
      update_id?: number;
      message?: { message_id?: number; chat?: { id?: number | string }; from?: { id?: number; username?: string }; text?: string };
      channel_post?: { message_id?: number; chat?: { id?: number | string }; from?: { id?: number; username?: string }; text?: string };
    };
    const msg = upd.message ?? upd.channel_post;
    const chatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : "";
    const text = (msg?.text ?? "").trim();
    if (!chatId || !text) return c.json({ ok: true });
    if (/^\/start(?:\s|$)/i.test(text)) {
      if (c.env.TELEGRAM_BOT_TOKEN) {
        await sendTelegramMessage(
          c.env,
          c.env.TELEGRAM_BOT_TOKEN,
          chatId,
          `Your SubEtha Telegram chat id is <code>${chatId}</code>. Add it as a Telegram endpoint at subetha.us/console.`,
        ).catch(() => {});
      }
      return c.json({ ok: true });
    }
    const ep = await endpointQueries.verifiedTelegramInbox(c.env.DB).bind(chatId).first<EndpointRecord>();
    if (!ep) return c.json({ ok: true });
    const ackMatch = /^\/?ack\s+([0-9a-z]{26})$/i.exec(text);
    if (ackMatch) {
      const topics = await endpointQueries.verifiedTelegramTopics(c.env.DB).bind(chatId).all<{ topic: string }>();
      for (const r of topics.results) await topicStub(c.env, r.topic).ack(ackMatch[1]!, "telegram");
      return c.json({ ok: true });
    }
    const cfg = JSON.parse(ep.config || "{}") as { inbound_topic?: string };
    if (!cfg.inbound_topic) return c.json({ ok: true });
    const price = actionPriceMicros(PRICES, "inbound_telegram", await accountTier(c.env, ep.account_id));
    const updateKey = String(upd.update_id ?? msg?.message_id ?? ulid());
    const charge = await accountStub(c.env, ep.account_id).charge(price, ledgerRef("intg", updateKey), null, {}, true, "sku=inbound_telegram");
    if (!charge.ok) return c.json({ ok: true });
    emitMetric(c.env, { accountId: ep.account_id, event: "inbound_telegram", transport: "telegram", sku: "inbound_telegram", revenueMicros: price, providerCostMicros: estimatedCostMicros("inbound_telegram", 1), units: 1 });
    const r = await topicStub(c.env, cfg.inbound_topic).publish({
      envelope: {
        topic: cfg.inbound_topic,
        message: truncateUtf8(text, MAX_MESSAGE_BYTES),
        tags: ["telegram"],
        telegram_from: msg?.from?.username ? `@${msg.from.username}` : chatId,
      } as never,
      caller: { accountId: ep.account_id, tokenId: null, deviceId: null, caps: { daily: null, total: null }, transports: null },
      autoCreateOwner: null,
      idempotencyKey: `telegram:${updateKey}`,
      bodyHash: updateKey,
      dryRun: false,
      route: { mode: "any", maxCost: null, deny: ["telegram"], allow: null },
    });
    if (!r.ok) console.warn("telegram inbound publish failed", r.error);
    return c.json({ ok: true });
  });
}

/** Queries on slack_teams and slack_bindings used outside this module. */
export const slackQueries = {
  unbindEndpoint: (db: D1Database) => db.prepare("UPDATE slack_bindings SET endpoint_id = NULL WHERE endpoint_id = ? AND account_id = ?"),
  deleteBindingsForTopic: (db: D1Database) => db.prepare("DELETE FROM slack_bindings WHERE topic = ? AND account_id = ?"),
  deleteBindingsForAccount: (db: D1Database) => db.prepare("DELETE FROM slack_bindings WHERE account_id = ?"),
  deleteTeamsForAccount: (db: D1Database) => db.prepare("DELETE FROM slack_teams WHERE account_id = ?"),
  teamsOf: (db: D1Database) => db.prepare("SELECT team_id FROM slack_teams WHERE account_id = ?"),
  bindingsOnTopics: (db: D1Database) => db.prepare("SELECT team_id, channel, topic, endpoint_id FROM slack_bindings WHERE account_id = ?2 AND topic IN (SELECT value FROM json_each(?1)) ORDER BY topic, channel"),
  moveBinding: (db: D1Database) => db.prepare("UPDATE slack_bindings SET account_id = ?4, endpoint_id = ?5 WHERE team_id = ?1 AND channel = ?2 AND account_id = ?3"),
  botToken: (db: D1Database) => db.prepare("SELECT bot_token FROM slack_teams WHERE team_id = ? AND account_id = ?"),
};
