// device-based-auth STATUS B17 VX11 `as_me` mode (its MS6, GO6, GH6): a webhook endpoint that
// posts as the owner through devicebasedauth.org's vendor proxy with its own approved credential.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asMeBody, renewEndpointCredentials, sendAsMe } from "../src/as-me.ts";
import { processJob } from "../src/delivery/consumer.ts";
import { loadEndpoint } from "../src/delivery/senders.ts";
import type { DeliveryJob, Env } from "../src/types.ts";
import { DBA_ISSUER } from "./dba.ts";
import { fakeDba, owner } from "./fake-broker.ts";
import { auth, balance, bootstrap, BASE } from "./helpers.ts";

const E = env as unknown as Env;
afterEach(() => vi.unstubAllGlobals());

const setup = (token: string, body: unknown) => SELF.fetch(`${BASE}/v1/endpoints/as-me`, { method: "POST", headers: auth(token), body: JSON.stringify(body) });
const finish = (token: string, id: string) => SELF.fetch(`${BASE}/v1/endpoints/${id}/as-me/finish`, { method: "POST", headers: auth(token) });
// "test_" subscriptions skip the subscription-row check (as the endpoint inspector's do).
const job = (topic: string, owner: string, endpoint: string, message: Record<string, unknown>, ref = `dlv:${crypto.randomUUID()}`): DeliveryJob =>
  ({ topic, owner, message: { topic, id: `m_${crypto.randomUUID()}`, ...message } as DeliveryJob["message"], sub: { id: `test_${endpoint}`, transport: "webhook", endpoint }, reservation: { ref, micros: 10_000 }, attempt: 0 });

async function teamsEndpoint(handle: string) {
  const broker = fakeDba({ answer: () => Response.json({ id: "msg1" }, { status: 201, headers: { "DBA-Cost-Microdollars": "30" } }) });
  const a = await owner(handle);
  const started = await setup(a.token, { mode: "teams", team: "t1", channel: "19:abc@thread.tacv2", name: "ops", budget_usd_per_month: 0.5 });
  expect(started.status).toBe(202);
  const view = (await started.json()) as Record<string, unknown>;
  const id = String(view.id);
  // The endpoint exists, unverified, so a subscription can wait for the approval.
  const sub = await SELF.fetch(`${BASE}/v1/subscriptions`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ topic: a.topic, endpoint_id: id }) });
  expect(sub.status).toBe(201);
  return { a, broker, id, view };
}

describe("as_me endpoints (DBA B17 VX11)", () => {
  it("enrolls one vendor action on one resource, verifies on approval and posts through the proxy as the owner", async () => {
    const { a, broker, id, view } = await teamsEndpoint("asmeteams");
    expect(view).toMatchObject({ kind: "webhook", format: "as_me", mode: "teams", verified: false, state: "pending", approval_url: `${DBA_ISSUER}/approve.html#enr_ticket` });
    expect(JSON.stringify(view)).not.toContain("secret-poll");
    const { header, payload } = broker.enrollments[0]!;
    expect((header.jwk as JsonWebKey).d).toBeUndefined();
    expect(payload).toMatchObject({ aud: ["graph.microsoft.com"], requested_by: "https://subetha.us", requested_account: a.dbaAccount, revocation_observers: ["subetha.us"],
      device: { name: "subetha.us endpoint ops (teams)" }, grants: [{ actions: ["ms:teams:send"], resources: ["channel:t1/19:abc@thread.tacv2"], limits: { spend_usd_per_month: 0.5 } }] });
    await expect(loadEndpoint(E, id)).rejects.toThrow(/not verified/);

    const done = (await (await finish(a.token, id)).json()) as Record<string, unknown>;
    expect(done).toMatchObject({ state: "active", verified: true, credential: { id: expect.stringMatching(/^crd_xf/) } });
    const row = await E.DB.prepare("SELECT sealed FROM endpoint_credentials WHERE endpoint_id = ?").bind(id).first<{ sealed: string }>();
    expect(row!.sealed).not.toContain("secret-poll");
    const listed = (await (await SELF.fetch(`${BASE}/v1/endpoints`, { headers: auth(a.token) })).json()) as { endpoints: Array<Record<string, unknown>> };
    expect(listed.endpoints.find((e) => e.id === id)).toMatchObject({ format: "as_me", mode: "teams", verified: true, target: { team: "t1", channel: "19:abc@thread.tacv2" } });

    const before = await balance(a.token);
    expect(await processJob(job(a.topic, a.account_id, id, { title: "Door <b>", message: "opened <script>x</script>\nby @bob", click: "https://ok.example/a" }), E)).toBe("delivered");
    const call = broker.calls[0]!;
    expect(call.path).toBe("/api/v1/microsoft/proxy/teams/t1/channels/19:abc@thread.tacv2/messages");
    expect(call.authorization).toMatch(/^DBA ey/);
    expect(call.proof).toMatchObject({ htm: "POST", htu: `${DBA_ISSUER}/api/v1/microsoft/proxy/teams/t1/channels/19:abc@thread.tacv2/messages` });
    const content = (call.body as { body: { contentType: string; content: string } }).body;
    expect(content.contentType).toBe("html");
    expect(content.content).toContain("<b>Door &lt;b&gt;</b>");
    expect(content.content).toContain("opened &lt;script&gt;x&lt;/script&gt;<br>by @bob");
    expect(content.content).toContain('<a href="https://ok.example/a">Open</a>');
    // The surcharge is charged once per delivery, even when the sender runs again for the same job.
    const again = job(a.topic, a.account_id, id, { message: "x" }, "dlv:fixed");
    const ep = await loadEndpoint(E, id);
    await sendAsMe(again, E, ep);
    const mid = await balance(a.token);
    await sendAsMe(again, E, ep);
    expect(await balance(a.token)).toBe(mid);
    expect(before - mid).toBeGreaterThan(0);
  });

  it("treats DBA refusals as permanent, retries rate limits, and revokes the credential when the endpoint is deleted", async () => {
    const { a, broker, id } = await teamsEndpoint("asmerefuse");
    await finish(a.token, id);
    broker.answer = () => Response.json({ error: "refused", code: "microsoft_scope_missing" }, { status: 403 });
    const ep = await loadEndpoint(E, id);
    await expect(sendAsMe(job(a.topic, a.account_id, id, { message: "x" }), E, ep)).rejects.toThrow(/HTTP 403: microsoft_scope_missing/);
    expect(await processJob(job(a.topic, a.account_id, id, { message: "x" }), E)).toBe("failed");
    broker.answer = () => Response.json({ error: "slow down", code: "microsoft_429" }, { status: 429 });
    expect(await processJob(job(a.topic, a.account_id, id, { message: "x" }), E)).toBe("retry");

    expect((await SELF.fetch(`${BASE}/v1/endpoints/${id}`, { method: "DELETE", headers: auth(a.token) })).status).toBe(200);
    expect(broker.revoked).toEqual([`${DBA_ISSUER}/api/v1/self/revoke`]);
    expect(await E.DB.prepare("SELECT 1 FROM endpoint_credentials WHERE endpoint_id = ?").bind(id).first()).toBeNull();
  });

  it("renews credentials ending within a week and stops endpoints whose credential ended", async () => {
    const { a, broker, id } = await teamsEndpoint("asmerenew");
    await finish(a.token, id);
    const now = Date.now();
    await E.DB.prepare("UPDATE endpoint_credentials SET exp = ? WHERE endpoint_id = ?").bind(Math.floor(now / 1000) + 86400, id).run();
    expect(await renewEndpointCredentials(E, now)).toMatchObject({ renewed: 1 });
    expect(broker.renewed).toHaveLength(1);
    await E.DB.prepare("UPDATE endpoint_credentials SET exp = ? WHERE endpoint_id = ?").bind(Math.floor(now / 1000) - 10, id).run();
    expect(await renewEndpointCredentials(E, now)).toMatchObject({ stopped: 1 });
    await expect(loadEndpoint(E, id)).rejects.toThrow(/not verified/);
    expect((await (await SELF.fetch(`${BASE}/v1/endpoints/${id}/as-me`, { headers: auth(a.token) })).json())).toMatchObject({ state: "expired" });
  });

  it("refuses bad setups and accounts without a devicebasedauth.org link", async () => {
    fakeDba();
    const a = await owner("asmebad");
    for (const body of [{ mode: "slack" }, { mode: "teams", team: "t1", channel: "../x" }, { mode: "gmail", to: "a@example.com" }, { mode: "outlook", to: ["a@example.com"], cc: ["b@example.com"] },
      { mode: "github_comment", repository_id: "acme/api", issue: 1 }, { mode: "google_chat", space: "AAA", budget_usd_per_month: 0 },
      { mode: "github_issue", repository_id: 1, issue: 2 }, { mode: "github_check_run", repository_id: 1 }, { mode: "github_check_run", repository_id: 1, check_name: "a\nb" },
      { mode: "github_dispatch", repository_id: 1, event_type: "" }, { mode: "github_dispatch", repository_id: 1, event_type: "x".repeat(101) }]) {
      expect((await setup(a.token, body)).status).toBe(400);
    }
    const lone = await bootstrap("asmelone", 1);
    expect((await setup(lone.token, { mode: "google_chat", space: "AAA" })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/endpoints`, { method: "POST", headers: auth(a.token), body: JSON.stringify({ kind: "webhook", format: "as_me", address: "https://example.com/x" }) })).status).toBe(400);
  });

  it("builds Gmail, Outlook, GitHub and Google Chat bodies with recipients fixed and message text neutralised", () => {
    const m = { topic: "@t/x", title: "Hi\r\nBcc: victim@example.com", message: "ping @octocat see [x](https://evil.example)" } as DeliveryJob["message"];
    const gmail = asMeBody("gmail", { to: ["a@example.com"] }, "@t/x", m) as { raw: string };
    const raw = atob(gmail.raw.replace(/-/g, "+").replace(/_/g, "/"));
    expect(raw.split("\r\n")[0]).toBe("To: a@example.com");
    expect(raw).not.toMatch(/^Bcc:/m);
    const subject = /^Subject: =\?UTF-8\?B\?(.+)\?=$/m.exec(raw)![1]!;
    expect(atob(subject)).toBe("Hi Bcc: victim@example.com");
    const outlook = asMeBody("outlook", { to: ["a@example.com", "b@example.com"] }, "@t/x", m) as { message: { toRecipients: unknown[]; body: { content: string } } };
    expect(outlook.message.toRecipients).toEqual([{ emailAddress: { address: "a@example.com" } }, { emailAddress: { address: "b@example.com" } }]);
    expect(outlook.message.body.content).toContain("— @t/x");
    const gh = asMeBody("github_comment", { repository_id: "1", issue: "2" }, "@t/x", m) as { body: string };
    expect(gh.body).not.toContain("@octocat");
    expect(gh.body).toContain("\\[x\\]\\(https://evil.example\\)");
    expect((asMeBody("google_chat", { space: "AAA" }, "@t/x", m) as { text: string }).text).toContain("ping @octocat");
  });

  it("opens issues, completes check runs and sends repository_dispatch with targets fixed by the owner", async () => {
    const m = { topic: "@t/x", id: "m1", title: "Deploy @team\nfailed", message: "ping @octocat", click: "https://ci.example/1", priority: 4, tags: ["ci"] } as DeliveryJob["message"];
    const issue = asMeBody("github_issue", { repository_id: "1" }, "@t/x", m) as { title: string; body: string };
    expect(issue.title).toBe("Deploy @\u200dteam failed");
    expect(issue.body).not.toContain("@octocat");
    expect(issue.body).toContain("https://ci.example/1");
    expect(() => asMeBody("github_check_run", { repository_id: "1", check_name: "subetha" }, "@t/x", m)).toThrow(/head_sha/);
    const sha = "a".repeat(40);
    const check = asMeBody("github_check_run", { repository_id: "1", check_name: "subetha" }, "@t/x", { ...m, github: { head_sha: sha, conclusion: "failure", name: "other" } }) as Record<string, unknown>;
    expect(check).toMatchObject({ name: "subetha", head_sha: sha, status: "completed", conclusion: "failure", details_url: "https://ci.example/1", output: { title: "Deploy @team failed" } });
    expect((check.output as { summary: string }).summary).not.toContain("@octocat");
    expect(asMeBody("github_check_run", { repository_id: "1", check_name: "subetha" }, "@t/x", { ...m, github: { head_sha: sha, conclusion: "stale" } })).toMatchObject({ conclusion: "neutral" });
    const dispatch = asMeBody("github_dispatch", { repository_id: "1", event_type: "subetha" }, "@t/x", { ...m, event_type: "other" }) as { event_type: string; client_payload: Record<string, unknown> };
    expect(dispatch).toEqual({ event_type: "subetha", client_payload: { topic: "@t/x", id: "m1", title: "Deploy @team\nfailed", message: "ping @octocat", click: "https://ci.example/1", priority: 4, tags: ["ci"] } });

    const broker = fakeDba({ answer: () => Response.json({ id: 9 }, { status: 201, headers: { "DBA-Cost-Microdollars": "30" } }) });
    const a = await owner("asmecheck");
    const started = (await (await setup(a.token, { mode: "github_check_run", repository_id: 42, check_name: "subetha notify" })).json()) as Record<string, unknown>;
    expect(broker.enrollments[0]!.payload).toMatchObject({ aud: ["github.com"], grants: [{ actions: ["github:checks:write"], resources: ["repo:42"] }] });
    const id = String(started.id);
    await finish(a.token, id);
    const before = await balance(a.token);
    expect(await processJob(job(a.topic, a.account_id, id, { message: "no commit" }), E)).toBe("failed");
    expect(broker.calls).toHaveLength(0);
    expect(await balance(a.token)).toBe(before);
    expect(await processJob(job(a.topic, a.account_id, id, { message: "built", github: { head_sha: sha, conclusion: "success" } }), E)).toBe("delivered");
    expect(broker.calls[0]!.path).toBe("/api/v1/github/proxy/repositories/42/check-runs");
    expect(broker.calls[0]!.body).toMatchObject({ name: "subetha notify", head_sha: sha, conclusion: "success" });
  });
});
