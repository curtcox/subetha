// devicebasedauth.org connector tokens on /mcp (connector.ts; DBA STATUS B17 VX6/AN2, DBA
// spec/credential.md §6d), against the stand-in issuer in test/dba.ts.
import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DBA_ISSUER, dbaConnector, dbaDevice, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap, expectConforms, publish, price } from "./helpers.ts";
import { hasChat } from "./with-chat.ts";

const E = env as unknown as { DB: D1Database };
type ToolResult = { isError: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
const rpc = (token: string, method: string, params: Record<string, unknown> = {}, url = `${BASE}/mcp`) =>
  SELF.fetch(url, { method: "POST", headers: auth(token, { "content-type": "application/json" }), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
const tool = async (token: string, name: string, args: Record<string, unknown>) => {
  const { result } = (await (await rpc(token, "tools/call", { name, arguments: args })).json()) as { result: ToolResult };
  await expectConforms(name, result);
  return result;
};
const err = async (r: Response) => (await r.json()) as { error: string; code?: string; reason?: string; dba_code?: string };
const devices = async (accountId: string) => (await E.DB.prepare("SELECT COUNT(*) AS n FROM devices WHERE account_id = ?").bind(accountId).first<{ n: number }>())!.n;

describe("devicebasedauth.org connector tokens", () => {
  it("work on /mcp with their grants' actions and topics, and create no device", async () => {
    const a = await bootstrap("conn", 1);
    const { token } = await dbaConnector(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@conn/agent*"] }] });
    const init = (await (await rpc(token, "initialize", { protocolVersion: "2025-06-18" })).json()) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect((await tool(token, "publish", { topic: "@conn/agent-out", message: "hi from Claude" })).isError).toBe(false);
    const polled = await tool(token, "poll", { topic: "@conn/agent-out" });
    expect(polled.isError).toBe(false);
    expect((polled.structuredContent!.messages as { message: string }[])[0]!.message).toBe("hi from Claude");
    expect((await tool(token, "estimate_cost", { topic: "@conn/agent-out" })).isError).toBe(false);
    // Outside the grant's topics, and the topic tools (no DBA action grants SubEtha's topics scope).
    const elsewhere = await tool(token, "publish", { topic: "@conn/other", message: "x" });
    expect(elsewhere.isError).toBe(true);
    expect(elsewhere.content[0]!.text).toContain("forbidden");
    expect((await tool(token, "list_topics", {})).isError).toBe(true);
    expect((await tool(token, "create_topic", { topic: "@conn/new" })).isError).toBe(true);
    expect(await devices(a.account_id)).toBe(0);
  });

  it("answer DBA's J8 dry run on publish with its price and send nothing (DBA B17 VX8)", async () => {
    const a = await bootstrap("conndry", 1);
    const { token } = await dbaConnector(await linkDba(a.account_id), { grants: [{ actions: ["subetha:publish", "subetha:subscribe"], resources: ["@conndry/agent*"] }] });
    const dry = async (name: string, args: Record<string, unknown>) => ((await (await rpc(token, "tools/call", { name, arguments: args, _meta: { "org.devicebasedauth/dry_run": true } })).json()) as { result: ToolResult }).result;
    const quoted = await dry("publish", { topic: "@conndry/agent-out", message: "not sent" });
    expect(quoted.isError).toBe(false);
    expect(quoted.structuredContent).toEqual({ dry_run: true, operation: "publish", price_microdollars: expect.any(Number) });
    expect((await tool(token, "publish", { topic: "@conndry/agent-out", message: "sent" })).isError).toBe(false);
    const polled = await tool(token, "poll", { topic: "@conndry/agent-out" });
    expect((polled.structuredContent!.messages as { message: string }[]).map((m) => m.message)).toEqual(["sent"]);
    const refused = await dry("poll", { topic: "@conndry/agent-out" });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]!.text).code).toBe("dry_run_unsupported");
  });

  it("stay connected on a refresh DBA couldn't charge for, with every call asking for a top-up", async () => {
    const a = await bootstrap("connunpaid", 1);
    const dbaAccount = await linkDba(a.account_id);
    const paid = await dbaConnector(dbaAccount);
    const { token } = await dbaConnector(dbaAccount, { unpaid: true, refresh: paid });
    expect((await rpc(token, "initialize", { protocolVersion: "2025-06-18" })).status).toBe(200);
    expect((await rpc(token, "tools/list")).status).toBe(200);
    const refused = await tool(token, "publish", { topic: "@connunpaid/a", message: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("Add credit at devicebasedauth.org");
    expect(refused.structuredContent).toMatchObject({ code: "dba_balance_empty", links: { deposit: `${DBA_ISSUER}/app.html#billing` } });
    const off = await SELF.fetch(`${BASE}/mcp`, { headers: auth(token) });
    expect(off.status).toBe(402);
    expect(await err(off)).toMatchObject({ code: "dba_balance_empty" });
    // The next refresh, after a top-up, is an ordinary token for the same connection.
    const { token: after } = await dbaConnector(dbaAccount, { refresh: paid });
    expect((await tool(after, "publish", { topic: "@connunpaid/a", message: "x" })).isError).toBe(false);
  });

  it("subscribe-only grants can't publish", async () => {
    const a = await bootstrap("connsub", 1);
    const { token } = await dbaConnector(await linkDba(a.account_id), { grants: [{ actions: ["subetha:subscribe"] }] });
    expect((await tool(token, "publish", { topic: "@connsub/x", message: "x" })).isError).toBe(true);
    expect((await publish("@connsub/x", "from the owner", auth(a.token))).status).toBe(200);
    const polled = await tool(token, "poll", { topic: "@connsub/x" });
    expect(polled.isError, polled.content[0]!.text).toBe(false);
  });

  it("are refused when unlinked, revoked, for another audience, or anywhere but /mcp", async () => {
    // Unlinked: the client connects and lists tools; each call says how to link (and isn't run).
    const unlinked = await dbaConnector("acct_connnobody");
    const init = (await (await rpc(unlinked.token, "initialize", { protocolVersion: "2025-06-18" })).json()) as { result: { instructions: string } };
    expect(init.result.instructions).toMatch(/^Not ready yet: devicebasedauth\.org account acct_connnobody isn't linked/);
    const listed = await rpc(unlinked.token, "tools/list");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)).toContain("publish");
    const call = await tool(unlinked.token, "publish", { topic: "@connrefuse/x", message: "x" });
    expect(call.isError).toBe(true);
    expect(call.structuredContent).toMatchObject({ code: "account_not_linked", dba_account: "acct_connnobody", links: { signin: expect.stringMatching(/\/console\/$/), link: expect.stringMatching(/#tab=devices$/) } });
    expect(call.content[0]!.text).toContain("Sign in with devicebasedauth.org");
    // Anything but a POST to /mcp still gets the 403.
    const off = await SELF.fetch(`${BASE}/mcp`, { headers: auth(unlinked.token) });
    expect(off.status).toBe(403);
    expect((await err(off)).reason).toBe("account_not_linked");
    // Once linked, the same token works without reconnecting.
    const later = await bootstrap("connlater", 1);
    await linkDba(later.account_id, "acct_connnobody");
    expect((await publish("@connlater/x", "hello", auth(later.token))).status).toBe(200);
    const after = await tool(unlinked.token, "poll", { topic: "@connlater/x" });
    expect(after.isError, after.content[0]!.text).toBe(false);

    const a = await bootstrap("connrefuse", 1);
    const dbaAccount = await linkDba(a.account_id);
    const wrongAud = await rpc((await dbaConnector(dbaAccount, { aud: ["cronly.org"] })).token, "tools/list");
    expect(wrongAud.status).toBe(401);
    expect((await err(wrongAud)).dba_code).toBe("wrong_audience");
    expect(wrongAud.headers.get("www-authenticate")).toContain('error="invalid_token"');

    const c = await dbaConnector(dbaAccount);
    expect((await rpc(c.token, "tools/list")).status).toBe(200);
    for (const [path, init] of [["/@connrefuse/x", { method: "POST", body: "x" }], ["/@connrefuse/x/json?poll=1", {}], ["/v1/whoami", {}], ["/v1/account", {}], ["/v1/dba/summary", {}], ["/v1/topics", {}]] as const) {
      const off = await SELF.fetch(`${BASE}${path}`, { ...init, headers: auth(c.token) });
      expect(off.status, path).toBe(403);
      expect((await err(off)).code, path).toBe("connector_mcp_only");
    }
    await c.revoke();
    const revoked = await rpc(c.token, "tools/list");
    expect(revoked.status).toBe(401);
    expect((await err(revoked)).dba_code).toBe("revoked");
    expect(await devices(a.account_id)).toBe(0);
  });

  it("are held to the per-client daily OAuth cap (0 turns them off) and to the grant's monthly cap", async () => {
    const a = await bootstrap("conncap", 1);
    const dbaAccount = await linkDba(a.account_id);
    const patch = (body: unknown) => SELF.fetch(`${BASE}/v1/account`, { method: "PATCH", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify(body) });
    expect((await patch({ oauth_daily_cap_micros: price("publish") + 4 })).status).toBe(200);
    const capped = await dbaConnector(dbaAccount);
    let last: ToolResult | null = null;
    for (let i = 0; i < 6; i++) {
      last = await tool(capped.token, "publish", { topic: "@conncap/a", message: `${i}` });
      if (last.isError) break;
    }
    expect(last!.isError).toBe(true);
    expect(last!.content[0]!.text).toContain("spend_cap_exceeded");
    // Another client (another connector record) has its own day.
    expect((await tool((await dbaConnector(dbaAccount)).token, "publish", { topic: "@conncap/a", message: "other" })).isError).toBe(false);

    expect((await patch({ oauth_daily_cap_micros: null })).status).toBe(200);
    const monthly = await dbaConnector(dbaAccount, { grants: [{ actions: ["subetha:publish"], limits: { spend_usd_per_month: (price("publish") + 4) / 1e6 } }] });
    let over: ToolResult | null = null;
    for (let i = 0; i < 6; i++) {
      over = await tool(monthly.token, "publish", { topic: "@conncap/a", message: `${i}` });
      if (over.isError) break;
    }
    expect(over!.isError).toBe(true);
    expect(over!.content[0]!.text).toContain("spend_cap_exceeded");

    expect((await patch({ oauth_daily_cap_micros: 0 })).status).toBe(200);
    // Turned off: the client stays connected (no 403 to make it ask for a reconnect) and each call says why.
    const offToken = (await dbaConnector(dbaAccount)).token;
    const off = await rpc(offToken, "tools/list");
    expect(off.status).toBe(200);
    const refused = await tool(offToken, "publish", { topic: "@conncap/a", message: "x" });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: "oauth_disabled", links: { settings: expect.stringMatching(/#tab=billing$/) } });
    expect((await err(await SELF.fetch(`${BASE}/mcp`, { headers: auth(offToken) }))).code).toBe("oauth_disabled");
    // A 2026-07-28 client that can open links is sent to the settings page instead (MCP_PLAN.md phase 4).
    const modern = async (extra: Record<string, unknown> = {}) => ((await (await SELF.fetch(`${BASE}/mcp`, {
      method: "POST", headers: auth(offToken, { "content-type": "application/json", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "publish" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "publish", arguments: { topic: "@conncap/a", message: "x" }, ...extra, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { url: {} } } } } }),
    })).json()) as { result: Record<string, any> }).result;
    const sent = await modern();
    expect(sent).toMatchObject({ resultType: "input_required", inputRequests: { open: { params: { mode: "url", url: expect.stringMatching(/#tab=billing$/) } } } });
    // Still turned off on the retry: the steps, as before.
    expect(await modern({ inputResponses: { open: { action: "accept" } }, requestState: sent.requestState })).toMatchObject({ resultType: "complete", isError: true, structuredContent: { code: "oauth_disabled" } });
  });

  it("leave DBA device credentials and API tokens as they were", async () => {
    const a = await bootstrap("connkeep", 1);
    const dbaAccount = await linkDba(a.account_id);
    const device = await dbaDevice(dbaAccount);
    expect((await SELF.fetch(`${BASE}/@connkeep/x`, { method: "POST", body: "d", headers: await device.headers("POST", `${BASE}/@connkeep/x`) })).status).toBe(200);
    expect((await publish("@connkeep/x", "token", auth(a.token))).status).toBe(200);
    expect((await (await rpc(a.token, "tools/list")).json() as { result: { tools: unknown[] } }).result.tools.length).toBe(hasChat ? 45 : 23);
  });

  it("are what the protected-resource metadata asks for: devicebasedauth.org, with subetha's actions", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const meta = await (await SELF.fetch(`${BASE}${path}`)).json();
      expect(meta).toEqual({
        resource: `${BASE}/mcp`, authorization_servers: [DBA_ISSUER],
        scopes_supported: ["subetha:publish", "subetha:subscribe", "subetha:notify", "subetha:account:read", "subetha:topics:setup", "subetha:routing:read", "subetha:routing:write", "subetha:tokens:write", "subetha:reports:setup", "subetha:workspaces:setup", "subetha:workspaces:channels:write"],
        bearer_methods_supported: ["header"], resource_documentation: expect.stringMatching(/\/docs\/agents\.html$/),
      });
    }
  });
});
