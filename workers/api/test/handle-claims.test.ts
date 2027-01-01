import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import type { Env } from "../src/types.ts";
import { bootstrap, call } from "./helpers.ts";
import { hasChat } from "./with-chat.ts";

const db = (env as unknown as Env).DB;
const claim = (token: string, handle: string) => call(token, "PUT", `/v1/account/handles/${handle}`);
const quote = (token: string, handle: string) => call(token, "GET", `/v1/account/handles/${handle}`);

it("charges the quoted record price once and leaves the primary handle and @me unchanged", async () => {
  const account = await bootstrap("hold-primary");
  const preview = await quote(account.token, "hold-secondary");
  expect(preview.body).toMatchObject({ available: true, owned: false });
  expect(preview.body.price_usd_micros).toBeGreaterThan(0);
  const result = await claim(account.token, "hold-secondary");
  expect(result.body).toEqual({ handle: "hold-secondary", charged_usd_micros: preview.body.price_usd_micros });
  expect((await claim(account.token, "hold-secondary")).body.charged_usd_micros).toBe(0);
  expect((await call(account.token, "GET", "/v1/account")).body).toMatchObject({ handle: "hold-primary", other_handles: ["hold-secondary"] });
  expect((await call(account.token, "GET", "/v1/whoami")).body.handle).toBe("hold-primary");
  if (hasChat) expect((await call(account.token, "POST", "/v1/chat/workspaces", { workspace: "hold-secondary" })).status).toBe(201);
});

it("allows exactly one of two accounts to claim the same handle", async () => {
  const first = await bootstrap("hold-race-a"), second = await bootstrap("hold-race-b");
  const results = await Promise.all([claim(first.token, "hold-race"), claim(second.token, "hold-race")]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM handles WHERE handle = 'hold-race'").first()).toEqual({ n: 1 });
});

it("counts transferred handles toward the limit, even when two new claims race", async () => {
  const account = await bootstrap("hold-limited");
  await db.batch([1, 2, 3, 4].map((n) => db.prepare("INSERT INTO handles (handle, account_id, added_at) VALUES (?, ?, 0)").bind(`hold-transferred-${n}`, account.account_id)));
  const results = await Promise.all([claim(account.token, "hold-fifth-a"), claim(account.token, "hold-fifth-b")]);
  expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect((await call(account.token, "GET", "/v1/account")).body.other_handles).toHaveLength(5);
});

it("refuses a reserved or purchased global name and frees the reservation after a refused charge", async () => {
  const funded = await bootstrap("hold-funding"), empty = await bootstrap("hold-empty", 0);
  await db.prepare("INSERT INTO topic_names (name, owner_account_id) VALUES (?, ?)").bind("hold-global", funded.account_id).run();
  expect((await claim(empty.token, "hold-global")).status).toBe(409);
  expect((await claim(funded.token, "admin")).status).toBe(409);
  expect((await claim(empty.token, "hold-can-retry")).status).toBe(402);
  expect((await claim(funded.token, "hold-can-retry")).status).toBe(200);
});
