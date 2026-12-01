// devicebasedauth.org STATUS B17 VX13: agent browsers may not use the sensitive routes.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { agentOf, isSensitive } from "../src/agent-traffic";
import { auth, BASE, bootstrap } from "./helpers.ts";

const chatgpt = { "signature-agent": '"https://chatgpt.com"', "signature-input": 'sig1=("@authority" "signature-agent");created=1;keyid="k";tag="web-bot-auth"', signature: "sig1=:AAAA:" };
const SENSITIVE: [string, string][] = [
  ["POST", "/v1/account"], ["PATCH", "/v1/account"], ["POST", "/v1/billing/checkout"], ["POST", "/v1/tokens"],
  ["POST", "/v1/devices/dba"], ["POST", "/v1/dba/signin/start"], ["POST", "/v1/dba/link/finish"],
  ["POST", "/v1/endpoints"], ["POST", "/v1/endpoints/e1/verify"], ["PATCH", "/v1/endpoints/e1"],
  ["POST", "/v1/slack/bindings"], ["POST", "/v1/ingest-sources"], ["POST", "/v1/ingest-sources/s1/secret"],
  ["POST", "/v1/push/credentials"], ["PATCH", "/v1/push/credentials/p1"],
];

describe("agent browsers", () => {
  it("are recognised by Web Bot Auth headers or Cloudflare's verified-bot mark", () => {
    expect(agentOf(new Request(BASE, { headers: chatgpt }))).toEqual({ agent: "https://chatgpt.com", name: "ChatGPT agent" });
    expect(agentOf(new Request(BASE, { headers: { "signature-input": 'a=();tag="web-bot-auth"' } }))).toEqual({ agent: null, name: "an agent browser" });
    expect(agentOf(new Request(BASE))).toBeNull();
  });

  it("are refused the sensitive routes, signed in or not, before anything else runs", async () => {
    const a = await bootstrap("agentguard", 1);
    for (const [method, path] of SENSITIVE) {
      expect(isSensitive(method, path), `${method} ${path}`).toBe(true);
      const r = await SELF.fetch(`${BASE}${path}`, { method, headers: auth(a.token, { "content-type": "application/json", ...chatgpt }), body: "{}" });
      expect(r.status, `${method} ${path}`).toBe(403);
      expect(((await r.json()) as { code?: string }).code).toBe("agent_not_allowed");
    }
  });

  it("may still revoke, read and use the API", async () => {
    for (const [method, path] of [["DELETE", "/v1/tokens/t1"], ["DELETE", "/v1/endpoints/e1"], ["DELETE", "/v1/dba/link"], ["GET", "/v1/account"], ["POST", "/mcp"], ["POST", "/v1/subscriptions"]] as const) {
      expect(isSensitive(method, path), `${method} ${path}`).toBe(false);
    }
    const a = await bootstrap("agentok", 1);
    const r = await SELF.fetch(`${BASE}/v1/account`, { headers: auth(a.token, chatgpt) });
    expect(r.status).not.toBe(403);
  });

  it("are named in the audit rows their requests write", async () => {
    const a = await bootstrap("agentaudit", 1);
    const put = (topic: string, extra: Record<string, string> = {}) => SELF.fetch(`${BASE}/v1/topics/@agentaudit/${topic}`, { method: "PUT", headers: auth(a.token, { "content-type": "application/json", ...extra }), body: "{}" });
    expect((await put("byagent", chatgpt)).status).toBeLessThan(300);
    expect((await put("byperson")).status).toBeLessThan(300);
    const { entries } = (await (await SELF.fetch(`${BASE}/v1/audit`, { headers: auth(a.token) })).json()) as { entries: { action: string; detail: { name?: string; via?: string } }[] };
    expect(entries.find((e) => e.detail?.name === "@agentaudit/byagent")?.detail.via).toBe("ChatGPT agent");
    expect(entries.find((e) => e.detail?.name === "@agentaudit/byperson")?.detail.via).toBeUndefined();
  });
});

