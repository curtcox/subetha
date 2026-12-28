import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { BASE, bootstrap, call } from "./helpers.ts";

const realFetch = globalThis.fetch, e = env as unknown as Env;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
afterEach(() => vi.unstubAllGlobals());

async function post(d: DbaDevice, path: string, value: object) {
  const url = BASE + path, method = "POST", body = JSON.stringify(value);
  return app.request(url, { method, body, headers: await d.headers(method, url) }, { ...e, DBA_API_KEY: "dba_k_workspace_test" }, ctx);
}

it("asks once for claim plus creation, once per invite, and only checks scope for channels", async () => {
  const account = await bootstrap("ws-device-owner", 5);
  const dba = await linkDba(account.account_id);
  const device = await dbaDevice(dba, { grants: [
    { actions: ["subetha:workspaces:setup"], resources: ["@ws-device-extra"], require: { step_up: true } },
    { actions: ["subetha:workspaces:channels:write"], resources: ["@ws-device-extra"] },
  ] });
  const asked: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: RequestInfo | URL, init: RequestInit = {}) => {
    if ((request instanceof Request ? request.url : String(request)) !== `${DBA_ISSUER}/api/v1/authorize`) return realFetch(request, init);
    asked.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Response.json(asked.length === 1 ? { allow: false, code: "gate_pending", gate_request: { id: "gr_1" } } : { allow: true, code: "ok" });
  });
  const path = "/v1/chat/workspaces", newWorkspace = { workspace: "ws-device-extra", claim_handle: true };
  expect((await post(device, path, { ...newWorkspace, workspace: "ws-device-other" })).status).toBe(403);
  expect(asked).toHaveLength(0);
  expect((await post(device, path, newWorkspace)).status).toBe(403);
  expect((await call(account.token, "GET", "/v1/account")).body.other_handles).toEqual([]);

  expect((await post(device, path, newWorkspace)).status).toBe(201);
  expect(asked[1]).toMatchObject({ action: "subetha:workspaces:setup", resource: "@ws-device-extra", request: { body_sha256: await sha256Base64url(JSON.stringify(newWorkspace)) } });
  expect((await post(device, path, newWorkspace)).status).toBe(200);
  expect((await post(device, "/v1/chat/ws-device-extra/channels", { name: "plans" })).status).toBe(201);
  expect((await post(device, "/v1/chat/ws-device-other/channels", { name: "plans" })).status).toBe(403);
  expect(asked).toHaveLength(2);

  const invites = "/v1/chat/ws-device-extra/invites", requestId = "a-unique-invite-id-001";
  expect((await post(device, invites, { request_id: requestId, role: "admin" })).status).toBe(403);
  expect((await post(device, invites, { request_id: requestId, credit_usd: 1 })).status).toBe(403);
  expect(asked).toHaveLength(2);
  expect((await post(device, invites, { request_id: requestId })).status).toBe(201);
  expect(asked[2]).toMatchObject({ resource: "@ws-device-extra", request: { body_sha256: await sha256Base64url(JSON.stringify({ request_id: requestId })) } });
  expect((await post(device, invites, { request_id: requestId })).status).toBe(409);
  expect((await call(account.token, "GET", invites)).body.invites).toHaveLength(1);
});
