import { env } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import { sha256Base64url } from "../src/dba-online.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaConnector, dbaDevice, linkDba, type DbaDevice } from "./dba.ts";
import { BASE, bootstrap, call } from "./helpers.ts";

const realFetch = globalThis.fetch, e = env as unknown as Env;
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
afterEach(() => vi.unstubAllGlobals());

/** Fakes devicebasedauth.org's online approvals: what it was asked. It allows them, unless `answer` says otherwise. */
function fakeApprovals(answer: (asked: number) => object = () => ({ allow: true, code: "ok" })): Record<string, unknown>[] {
  const asked: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: RequestInfo | URL, init: RequestInit = {}) => {
    if ((request instanceof Request ? request.url : String(request)) !== `${DBA_ISSUER}/api/v1/authorize`) return realFetch(request, init);
    asked.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Response.json(answer(asked.length));
  });
  return asked;
}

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
  const asked = fakeApprovals((n) => (n === 1 ? { allow: false, code: "gate_pending", gate_request: { id: "gr_1" } } : { allow: true, code: "ok" }));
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

it("lets a connected client quote and create its owner's workspace through MCP", async () => {
  const account = await bootstrap("ws-mcp-owner", 5), dba = await linkDba(account.account_id);
  const connector = await dbaConnector(dba, { grants: [
    { actions: ["subetha:workspaces:setup", "subetha:workspaces:channels:write"], resources: ["@ws-mcp-team"] },
    { actions: ["subetha:publish", "subetha:subscribe"], resources: ["@ws-mcp-team/*"] },
  ] });
  const asked = fakeApprovals();
  const rpc = async (name: string, args: object) => {
    const response = await app.request(`${BASE}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${connector.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }, { ...e, DBA_API_KEY: "dba_k_workspace_test" }, ctx);
    return ((await response.json()) as { result: { structuredContent: unknown; isError: boolean } }).result;
  };
  const workspace = "ws-mcp-team";
  expect(await rpc("chat_workspace_quote", { workspace })).toMatchObject({ isError: false, structuredContent: { available: true, handle: workspace } });
  expect(await rpc("chat_create_workspace", { workspace, claim_handle: true })).toMatchObject({ isError: false, structuredContent: { workspace: { owner: account.account_id }, next: expect.stringContaining("chat_join") } });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toMatchObject({ action: "subetha:workspaces:setup", resource: `@${workspace}`, request: { url: `${BASE}/mcp` } });
  expect(await rpc("chat_list_channels", {})).toMatchObject({ isError: false, structuredContent: { joinable: [{ workspace }] } });
  expect(await rpc("chat_join", { workspace, handle: "helper" })).toMatchObject({ isError: false });
  expect(await rpc("chat_create_channel", { workspace, name: "planning" })).toMatchObject({ isError: false });
  expect(await rpc("chat_create_invite", { workspace, request_id: "another-unique-request" })).toMatchObject({ isError: false });
  expect(asked).toHaveLength(2);
});

it("shows the person the handle and its price before a connected client claims it", async () => {
  const account = await bootstrap("ws-ask-owner", 5), dba = await linkDba(account.account_id);
  const connector = await dbaConnector(dba, { grants: [{ actions: ["subetha:workspaces:setup"], resources: ["@ws-ask-team"] }] });
  const approvals = fakeApprovals();
  const create = async (extra: object = {}) => {
    const response = await app.request(`${BASE}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${connector.token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "chat_create_workspace" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "chat_create_workspace", arguments: { workspace: "ws-ask-team", claim_handle: true }, ...extra,
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } }, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } },
      } }),
    }, { ...e, DBA_API_KEY: "dba_k_workspace_test" }, ctx);
    return ((await response.json()) as { result: Record<string, unknown> }).result;
  };
  const held = async () => (await call(account.token, "GET", "/v1/account/handles/ws-ask-team")).body.owned;
  const asked = await create();
  expect(asked).toMatchObject({ resultType: "input_required", inputRequests: { confirm: { params: { mode: "form", message: expect.stringMatching(/@ws-ask-team for \$0\.\d+/) } } } });
  expect(await create({ requestState: asked.requestState, inputResponses: { confirm: { action: "decline" } } })).toMatchObject({ isError: true, structuredContent: { code: "not_confirmed" } });
  expect([approvals.length, await held()]).toEqual([0, false]);
  expect(await create({ requestState: asked.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } })).toMatchObject({ isError: false, structuredContent: { workspace: { owner: account.account_id } } });
  expect([approvals.length, await held()]).toEqual([1, true]);
  // The handle is held now, so the same call has nothing to ask and makes nothing twice.
  expect(await create()).toMatchObject({ resultType: "complete", isError: false });
  expect(approvals).toHaveLength(1);
});
