// SubEtha Chat Phase 6 exit (CHAT_PLAN.md): a Python bot over MQTT answers /deploy. The bot
// (docs/samples/python/deploy_bot_mqtt.py) speaks only MQTT; the subetha-mqtt gateway, run with the
// bot member's token, bridges the command topic @ws/k_deploy to a broker (aedes, in-process here).
// Alice runs /deploy in the app: one answer only she sees, then one posted in the channel.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Aedes } from "aedes";
import { expect, test, type Page } from "@playwright/test";
import { BASE_URL } from "../playwright.config.ts";
import { auth, bootstrap } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const PYTHON = process.env.E2E_PYTHON ?? "python3";
const pyEnv = { ...process.env, PYTHONPATH: [join(ROOT, "gateways/mqtt/src"), join(ROOT, "sdk/python/src"), process.env.PYTHONPATH].filter(Boolean).join(":"), PYTHONUNBUFFERED: "1" };
const hasPython = spawnSync(PYTHON, ["-c", "import paho.mqtt, subetha, subetha_mqtt"], { env: pyEnv }).status === 0;

/** Starts a process and resolves once a line of its output matches. */
function start(args: string[], env: NodeJS.ProcessEnv, ready: RegExp, log: string[]): Promise<ChildProcess> {
  const p = spawn(PYTHON, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${args.join(" ")} didn't start:\n${log.join("")}`)), 20_000);
    const on = (b: Buffer) => {
      log.push(b.toString());
      if (ready.test(log.join(""))) { clearTimeout(timer); resolve(p); }
    };
    p.stdout!.on("data", on);
    p.stderr!.on("data", on);
    p.on("exit", (code) => { clearTimeout(timer); reject(new Error(`${args.join(" ")} exited (${code}):\n${log.join("")}`)); });
  });
}

async function typeCommand(page: Page, text: string) {
  const editor = page.locator(".main .composer .cm-content");
  await editor.click();
  await editor.pressSequentially(text);
}

// CI installs them (.github/workflows/ci.yml); elsewhere the test is skipped without them.
test.skip(!hasPython && !process.env.CI, `needs ${PYTHON} with paho-mqtt, sdk/python and gateways/mqtt`);

test("a Python bot over MQTT answers /deploy", async ({ browser, request }) => {
  const alice = await bootstrap(request, 5);
  const botAccount = await bootstrap(request, 5);
  const ws = alice.handle;
  expect((await request.post("/v1/chat/workspaces", { headers: auth(alice.token), data: {} })).status()).toBe(201);
  // Registered commands are off by default and need every member's consent: Alice turns them on
  // and accepts; the bot accepts as it joins.
  expect((await request.put(`/v1/chat/${ws}/policy`, { headers: auth(alice.token), data: { mechanisms: { user_commands: "allow" } } })).ok()).toBe(true);
  expect((await request.post(`/v1/chat/${ws}/policy/consent`, { headers: auth(alice.token), data: { mechanisms: ["user_commands"] } })).ok()).toBe(true);
  const invite = (await (await request.post(`/v1/chat/${ws}/invites`, { headers: auth(alice.token), data: { role: "bot", kind: "bot" } })).json()) as { code: string };
  expect((await request.post(`/v1/chat/${ws}/join`, { headers: auth(botAccount.token), data: { code: invite.code, handle: "deploybot", agent: "deploy-bot-mqtt/1", accept: ["user_commands"] } })).status()).toBe(201);
  const reg = await request.put(`/v1/chat/${ws}/commands/deploy`, {
    headers: auth(alice.token),
    data: {
      description: "Deploy the app", bot: "deploybot", handler: { type: "topic" },
      args: { type: "object", properties: { env: { type: "string", enum: ["staging", "prod"] }, force: { type: "boolean" } }, required: ["env"] },
    },
  });
  expect(reg.status()).toBe(200);

  // The broker, the bot, then the gateway (which replays the command topic from the start).
  const broker = await Aedes.createBroker();
  const server: Server = createServer(broker.handle);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const dir = mkdtempSync(join(tmpdir(), "subetha-mqtt-e2e-"));
  writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1, cursors: { [`@${ws}/k_deploy`]: "all" } }));
  writeFileSync(join(dir, "gateway.toml"), [
    `relay_url = "${BASE_URL}"`, `token = "${botAccount.token}"`, `broker_host = "127.0.0.1"`, `broker_port = ${port}`,
    `client_id = "subetha-e2e-gateway"`, `data_dir = "${dir}"`, "", "[[topics]]", `topic = "@${ws}/k_deploy"`, `mqtt_topic = "bots/deploy"`,
  ].join("\n"));
  const procs: ChildProcess[] = [];
  const botLog: string[] = [], gatewayLog: string[] = [];
  try {
    procs.push(await start([join(ROOT, "docs/samples/python/deploy_bot_mqtt.py")], { ...pyEnv, MQTT_HOST: "127.0.0.1", MQTT_PORT: String(port), MQTT_TOPIC: "bots/deploy" }, /waiting for \/deploy/, botLog));
    procs.push(await start(["-m", "subetha_mqtt.cli", "--config", join(dir, "gateway.toml")], pyEnv, /k_deploy <-> MQTT bots\/deploy/, gatewayLog));

    const a = await browser.newPage();
    await a.goto("/chat/");
    await a.locator("#token").fill(alice.token);
    await a.locator("#tokenSignin").click();
    await a.goto(`/chat/@${ws}/general`);
    await expect(a.locator(".main .live-dot.on")).toBeVisible();

    // The composer completes the command and shows its usage.
    await typeCommand(a, "/dep");
    const option = a.locator(".cm-tooltip-autocomplete li", { hasText: "/deploy" });
    await expect(option).toContainText("<staging|prod> [force]");
    await option.click();
    await a.locator(".main .cm-content").pressSequentially("moon");
    await a.keyboard.press("Enter");
    // Bad arguments: the usage, only for Alice.
    await expect(a.locator(".ephemeral.error")).toContainText("usage: /deploy <staging|prod> [force]");

    // Production from #general: the bot answers only Alice.
    await typeCommand(a, "/deploy prod");
    await a.keyboard.press("Enter");
    const privately = a.locator(".ephemeral", { hasText: "Production deploys run from" });
    await expect(privately).toBeVisible({ timeout: 30_000 });
    await expect(privately).toContainText("Only visible to you");
    await expect(privately).toContainText("/deploy · @deploybot");

    // Staging: the bot posts in the channel, as itself.
    await typeCommand(a, "/deploy staging");
    await a.keyboard.press("Enter");
    const posted = a.locator(".main .msg", { hasText: "Deploying to staging for" });
    await expect(posted).toBeVisible({ timeout: 30_000 });
    await expect(posted.locator("strong")).toHaveText("staging");
    await expect(posted).toContainText("deploybot");

    // Nobody else sees the private answer: it isn't in the channel.
    const history = (await (await request.get(`/v1/chat/${ws}/channels/general/messages`, { headers: auth(alice.token) })).json()) as { messages: { message?: string; from?: { handle?: string } }[] };
    expect(history.messages.map((m) => m.message)).not.toContain("Production deploys run from #ops (or add `force=yes`).");
    expect(history.messages.find((m) => m.message?.startsWith("Deploying to **staging**"))?.from?.handle).toBe("deploybot");
    expect(botLog.join("")).toContain("/deploy staging from @");
    await a.close();
  } catch (e) {
    const inboxT = ((await (await request.get(`/v1/chat/${ws}/me/unreads`, { headers: auth(alice.token) })).json()) as { inbox: string }).inbox;
    const dbg = [await (await request.get(`/${inboxT}/json?poll=1&since=all`, { headers: auth(alice.token) })).text(), await (await request.get(`/@${ws}/k_deploy/json?poll=1&since=all`, { headers: auth(alice.token) })).text()].join("\n=====\n");
    throw new Error(`${(e as Error).message}\n--- relay ---\n${dbg}\n--- bot ---\n${botLog.join("")}\n--- gateway ---\n${gatewayLog.join("")}`, { cause: e });
  } finally {
    for (const p of procs) p.kill();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => broker.close(() => r()));
  }
});
