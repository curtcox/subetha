// Runs every TypeScript docs sample (docs/samples/ts) against this Worker, so a broken sample
// fails the build (PLAN §10). docs/samples/test checks that each sample is exercised here.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SampleContext } from "../../../docs/samples/ts/_context.ts";
import { app } from "../src/app.ts";
import { signWebhook } from "../src/delivery/webhook.ts";
import type { Env } from "../src/types.ts";
import { BASE, bootstrap } from "./helpers.ts";
import { DBA_ISSUER, dbaDevice, linkDba } from "./dba.ts";

const E = env as unknown as Env;
const realFetch = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

// Samples are imported dynamically so the Worker's typecheck doesn't follow them into the
// browser/Node parts of the SDK (docs/samples typechecks them with DOM types).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sample = { run(ctx: SampleContext): Promise<any>; [k: string]: any };
const sample = (name: string): Promise<Sample> => import(`../../../docs/samples/ts/${name}.ts`);

/**
 * SELF.fetch, except that an abort signal ends the response body instead of aborting the fetch.
 * workerd reports an aborted (or cancelled) service-binding stream as an unhandled rejection even
 * when the caller (here, the SDK closing a subscription) handles it.
 */
const selfFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const { signal, ...rest } = init ?? {};
  const r = await SELF.fetch(input as string, rest as RequestInit);
  if (!signal || !r.body) return r;
  const reader = r.body.getReader();
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let stopped = false;
  signal.addEventListener("abort", () => {
    if (stopped) return;
    stopped = true;
    ctrl.close();
  });
  const body = new ReadableStream<Uint8Array>({
    start: (c) => void (ctrl = c),
    async pull(c) {
      const x = await reader.read();
      if (stopped) return;
      if (x.done) c.close();
      else c.enqueue(x.value);
    },
  });
  return new Response(body, r);
}) as unknown as typeof fetch;

let n = 0;
async function context(): Promise<SampleContext> {
  const handle = `sample${++n}`;
  const b = await bootstrap(handle, 5);
  const device = await dbaDevice(await linkDba(b.account_id));
  return { baseUrl: BASE, token: b.token, topic: `@${handle}/demo`, fetch: selfFetch, dba: { headers: device.headers } };
}

const run = async (name: string) => (await sample(name)).run(await context());

describe("docs samples (TypeScript)", () => {
  it("publish.ts", async () => {
    const m = await run("publish");
    expect(m.id).toMatch(/^[0-9A-Z]{26}$/);
    expect(m.priority).toBe(4);
    expect(m.tags).toEqual(["backup", "white_check_mark"]);
  });

  it("publish-fetch.ts", async () => {
    const { msg, cost } = await run("publish-fetch");
    expect(msg.priority).toBe(4);
    expect(msg.tags).toEqual(["door", "warning"]);
    expect(cost).toBeGreaterThan(0);
  });

  it("subscribe.ts", async () => {
    const m = await run("subscribe");
    expect(m.message).toBe("hello, subscriber");
  });

  it("poll.ts", async () => {
    const msgs = (await run("poll")) as { message: string }[];
    expect(msgs.map((m) => m.message)).toEqual(["disk 91% full"]);
  });

  it("push-handling.ts", async () => {
    const { endpointId, message, sent } = await run("push-handling");
    expect(endpointId).toMatch(/^ep_/);
    expect(message.message).toBe(sent.message);
    expect(message.truncated).toBeUndefined();
  });

  it("dry-run.ts", async () => {
    const est = await run("dry-run");
    expect(est.dry_run).toBe(true);
    expect(est.estimate_usd_micros).toBeGreaterThan(0);
  });

  it("idempotency.ts", async () => {
    const { a, b } = await run("idempotency");
    expect(b.id).toBe(a.id);
  });

  it("signed.ts", async () => {
    const r = await run("signed");
    expect(r.valid).toBe(true);
    expect(r.sent.sender).toBe(r.deviceId);
  });

  it("e2ee.ts", async () => {
    const { plain, wire } = await run("e2ee");
    expect(plain.message).toBe("The door code is 4721");
    expect(plain.title).toBe("Secret");
    expect(wire.enc?.alg).toBe("xchacha20poly1305");
    expect(wire.title).toBeUndefined();
    expect(wire.message).not.toContain("4721");
  });

  it("key-sharing.ts", async () => {
    const { msg, wrapped } = await run("key-sharing");
    expect(msg.message).toBe("Gate code is 0451");
    expect(msg.enc).toBeUndefined();
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0].alg).toBe("x25519-xchacha20poly1305");
  });

  it("edge.ts", async () => {
    const { viaSound, again, seconds, sourceBlocks } = await run("edge");
    expect(viaSound.message).toBe("Door opened");
    expect(viaSound.sig).toMatch(/^ed25519:/);
    expect(again).toEqual([]);
    expect(seconds).toBeLessThan(15);
    expect(sourceBlocks).toBeGreaterThanOrEqual(1);
  });

  it("edge-bridge.ts", async () => {
    const { offline, onRelay } = await run("edge-bridge");
    expect(onRelay.map((m: { message: string }) => m.message)).toEqual(expect.arrayContaining(["Battery low", "Firmware update available"]));
    expect(offline.map((m: { message: string }) => m.message)).toEqual(["Firmware update available"]);
    expect(offline[0].hops).toBe(0);
  });

  it("tokens.ts", async () => {
    expect((await run("tokens")).denied).toBe("forbidden");
  });

  it("chat.ts", async () => {
    const { root, messages, thread } = await run("chat");
    expect(root.chat).toEqual({ v: 1, kind: "post" });
    expect(messages).toEqual([expect.objectContaining({ id: root.id, reply_count: 1, reactions: [expect.objectContaining({ emoji: ":tada:", count: 1 })] })]);
    expect(thread.map((m: { message: string }) => m.message)).toEqual(["Deploying **v2.4** to production :rocket:", "Smoke tests green"]);
  });

  it("chat-media.ts", async () => {
    const { post, emoji, message } = await run("chat-media");
    expect(post.attachments).toEqual([expect.objectContaining({ name: "chart.png", type: "image/png", size: 70, width: 1, height: 1 })]);
    expect(emoji).toEqual([expect.objectContaining({ name: "shipit", type: "image/png" })]);
    expect(message.reactions).toEqual([expect.objectContaining({ emoji: ":shipit:", count: 1 })]);
  });

  it("chat-attention.ts", async () => {
    const { inbox, rooms, reminder, later, unreads } = await run("chat-attention");
    expect(inbox).toMatch(/^@[a-z0-9-]+\/m-[a-z0-9-]+_inbox$/);
    expect(rooms).toEqual([expect.objectContaining({ channel: "general", unread: 0 })]);
    expect(reminder).toMatchObject({ text: "Release notes are up", state: "pending" });
    expect(later).toMatchObject({ message: "Standup in 10 minutes", state: "pending" });
    expect(unreads.rooms[0]).toMatchObject({ level: "mute", unread: 0 });
  });

  it("chat-policy.ts", async () => {
    const { mechanisms, refused, paid, entries } = await run("chat-policy");
    expect(mechanisms.length).toBeGreaterThan(20);
    expect(refused).toMatch(/forbidden in this channel/);
    expect(paid).toMatchObject({ workspace: "allow", applies: true, accepted: true });
    expect((entries as { action: string }[]).map((e) => e.action)).toEqual(expect.arrayContaining(["policy.set", "consent.accept"]));
  });

  it("chat-commands.ts", async () => {
    const { cmd, ran, invocation, reminded, history } = await run("chat-commands");
    expect(cmd).toMatchObject({ name: "deploy", usage: "<staging|prod> [force]", topic: expect.stringMatching(/\/k_deploy$/) });
    expect(cmd.secret).toMatch(/^whsec_/);
    expect(ran).toMatchObject({ command: "deploy", handler: "topic" });
    expect(invocation).toMatchObject({ command: "deploy", args: { env: "prod", force: true }, channel: "general" });
    expect(reminded.ephemeral).toMatch(/^Reminder set for/);
    expect((history.messages as { message?: string }[]).map((m) => m.message)).toContain("Deploying **prod** :rocket:");
  });

  it("chat-integrations.ts", async () => {
    const { answer, rss, feed, completions, history } = await run("chat-integrations");
    expect(answer).toBe("ok");
    expect((history.messages as { message?: string }[]).map((m) => m.message)).toContain("Build **passed** for [build 42](https://ci.example.com/42)");
    expect(feed.urls.atom).toMatch(/\/feeds\/sfeed_[a-z2-7]{32}\/atom$/);
    expect(rss).toContain("<title>Acme #general</title>");
    expect(rss).toContain("Build passed for build 42");
    expect(completions).toMatchObject({ kind: "channel", items: [expect.objectContaining({ label: "#general" })] });
  });

  it("chat-search.ts", async () => {
    const { page, all } = await run("chat-search");
    expect(page.results).toEqual([expect.objectContaining({ channel: "general", snippet: "Deploy of v2 to staging failed, rolling back" })]);
    expect(page.results[0].marks).toEqual([[0, 6]]);
    expect((all as { message?: string }[]).map((m) => m.message)).toContain("Deploy of **v2** to staging failed, rolling back");
  });

  it("chat-e2ee.ts", async () => {
    const { stored, readable } = await run("chat-e2ee");
    expect((stored as { message: string; enc?: unknown }[])[0]!.enc).toBeTruthy();
    expect((stored as { message: string }[])[0]!.message).not.toContain("revenue");
    expect((readable as { message?: string }[]).map((m) => m.message)).toEqual(["Q3 numbers are **in**: revenue +18%"]);
  });

  it("topic-policy.ts", async () => {
    expect((await run("topic-policy")).status).toBe(200);
  });

  it("webhook.ts", async () => {
    const { endpoint, subscription } = await run("webhook");
    expect(endpoint.id).toMatch(/^ep_/);
    expect(endpoint.secret).toMatch(/^whsec_/);
    expect(subscription.id).toMatch(/^sub_/);
  });

  it("verify-webhook.ts", async () => {
    const { verifyWebhook, handleWebhook } = await sample("verify-webhook");
    const body = JSON.stringify({ id: "01JD0000000000000000000000", topic: "@a/b", message: "hi" });
    const header = await signWebhook("whsec_test", body);
    expect(await verifyWebhook("whsec_test", header, body)).toBe(true);
    expect(await verifyWebhook("whsec_test", header, body + " ")).toBe(false);
    expect(await verifyWebhook("whsec_other", header, body)).toBe(false);
    expect(await verifyWebhook("whsec_test", await signWebhook("whsec_test", body, 1_000_000), body)).toBe(false);
    const ok = await handleWebhook(new Request("https://example.com/hook", { method: "POST", body, headers: { "x-subetha-signature": header } }), "whsec_test");
    expect(ok.status).toBe(200);
  });

  it("devices.ts", async () => {
    const r = await run("devices");
    expect(r.status).toBe(200);
    expect(r.msg.message).toBe("garage door open");
  });

  it("mcp.ts", async () => {
    const r = await run("mcp");
    expect(r.tools).toContain("wait_for_message");
    expect(r.estimate.estimate_usd_micros).toBeGreaterThan(0);
    expect(r.sent.message).toBe("Deploy finished");
    expect(r.inbox.messages).toHaveLength(1);
  });

  it("attachment.ts", async () => {
    const r = await run("attachment");
    expect(r.status).toBe(200);
    expect(r.msg.attachment).toMatchObject({ name: "energy.csv", type: "text/csv" });
    expect(r.msg.message).toBe("Yesterday's energy report");
    expect(r.downloaded).toContain("2026-11-21,12.9");
  });

  it("trace.ts", async () => {
    const t = await run("trace");
    expect(t.id).toBeTruthy();
    expect(t.cost_micros).toBeDefined();
  });

  it("alert-setup.ts", async () => {
    const handle = `sample${++n}`;
    const b = await bootstrap(handle, 5);
    const topic = `@${handle}/demo`;
    const device = await dbaDevice(await linkDba(b.account_id), {
      grants: [
        { actions: ["subetha:publish", "subetha:subscribe", "subetha:topics:setup", "subetha:routing:read", "subetha:routing:write"], resources: [`@me/demo_alerts*`] },
        { actions: ["subetha:tokens:write"], resources: [`@me/demo_alerts*`], limits: { spend_usd_per_month: 2 }, require: { step_up: true } },
      ],
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${DBA_ISSUER}/api/v1/authorize`) return Response.json({ allow: true });
      return realFetch(input, init);
    });
    const fakeCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const sampleFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
      app.request(input instanceof Request ? input.url : String(input), init, { ...E, DBA_API_KEY: "dba_k_sample" } as Env, fakeCtx)) as unknown as typeof fetch;
    const r = await (await sample("alert-setup")).run({
      baseUrl: BASE, token: b.token, topic, fetch: sampleFetch, dba: { headers: device.headers },
    });
    expect(r.ep.id).toMatch(/^ep_/);
    expect(r.sub.id).toMatch(/^sub_/);
    expect(r.ciToken).toMatch(/^se_[a-z2-7]{16}_[a-z2-7]{32}$/);
    expect(r.msg.id).toBeTruthy();
    expect(r.trace.id).toBe(r.msg.id);
    expect(JSON.stringify(r.trace)).not.toContain("hooks.example.com/alerts");
  });
});
