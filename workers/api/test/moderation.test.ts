// Topic moderation (devicebasedauth.org OA8; src/transforms.ts kind "moderate", src/transform-run.ts):
// every unencrypted message, signed ones too, screened with OpenAI's free moderation through
// devicebasedauth.org's POST /api/v1/openai/moderations on the topic's own credential, and refused
// when DBA's answer lists categories.
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deviceKeyFromSeed, hexDecode, signEnvelope, ulid } from "@subetha/sdk/protocol";
import { fakeDba, finish, latest, owner, put } from "./fake-broker.ts";
import { auth, BASE, price } from "./helpers.ts";

afterEach(() => vi.unstubAllGlobals());

const verdict = (refused: string[]) => Response.json({ model: "omni-moderation-latest", flagged: refused.length > 0, refused, threshold: 0.8, results: [], cost_microdollars: 10 }, { headers: { "DBA-Cost-Microdollars": "10", "DBA-Payer": "balance" } });

describe("topic moderation (DBA OA8)", () => {
  it("asks for a balance-paid grant on the moderation model and refuses flagged messages", async () => {
    let refused: string[] = [];
    const broker = fakeDba({ answer: () => verdict(refused) });
    const a = await owner("modtopic");
    const started = await put(a.token, a.topic, { kind: "moderate", budget_usd_per_month: 0.1 });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ kind: "moderate", provider: "openai", model: "omni-moderation-latest", on_failure: "deliver" });
    expect(broker.enrollments[0]!.payload.grants).toEqual([{ actions: ["dba:models:invoke"], resources: ["openai/omni-moderation-latest"], limits: { spend_usd_per_month: 0.1, payers: ["balance"] } }]);
    expect(((await (await finish(a.token, a.topic)).json()) as { state: string }).state).toBe("active");

    const ok = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token, { title: "disk" }), body: "disk at 97%" });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-transform")).toBe("ok");
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "disk at 97%", title: "disk" });
    expect(broker.calls[0]).toMatchObject({ path: "/api/v1/openai/moderations", body: { model: "omni-moderation-latest", input: ["disk", "disk at 97%"] } });
    const trace = (await (await SELF.fetch(`${BASE}/v1/traces/${String((await latest(a.token, a.topic)).id)}?topic=${encodeURIComponent(a.topic)}`, { headers: auth(a.token) })).json()) as { transform: Record<string, unknown> };
    expect(trace.transform).toMatchObject({ kind: "moderate", ok: true, refused: [], subetha_microdollars: price("transform"), dba_microdollars: 10 });

    refused = ["harassment"];
    const no = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "something nasty" });
    expect(no.status).toBe(403);
    expect(await no.json()).toMatchObject({ error: "forbidden", moderation: { categories: ["harassment"] } });
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "disk at 97%" });

    // A signed message is screened too, and refused or delivered exactly as sent.
    const key = await deviceKeyFromSeed(hexDecode("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb"));
    const signed = (message: string) => signEnvelope({ id: ulid(), time: Math.floor(Date.now() / 1000), topic: a.topic, message }, key);
    const post = async (message: string) => SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify(await signed(message)) });
    expect((await post("signed nasty")).status).toBe(403);
    refused = [];
    const fine = await signed("signed fine");
    expect((await SELF.fetch(`${BASE}/`, { method: "POST", headers: auth(a.token, { "content-type": "application/json" }), body: JSON.stringify(fine) })).status).toBe(200);
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "signed fine", sig: fine.sig });
    expect(broker.calls.map((c) => c.body.input)).toEqual([["disk", "disk at 97%"], ["something nasty"], ["signed nasty"], ["signed fine"]]);
  });

  it("fails open or closed as the owner chose when DBA cannot screen", async () => {
    fakeDba({ answer: () => Response.json({ error: "x", code: "moderation_unavailable" }, { status: 503, headers: { "DBA-Cost-Microdollars": "10" } }) });
    const a = await owner("modfail");
    await put(a.token, a.topic, { kind: "moderate", budget_usd_per_month: 0.1 });
    await finish(a.token, a.topic);
    const open = await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "hello" });
    expect(open.headers.get("x-transform")).toBe("failed; reason=moderation_unavailable");
    expect(await latest(a.token, a.topic)).toMatchObject({ message: "hello", tags: ["transform-failed"] });
    expect((await put(a.token, a.topic, { kind: "moderate", on_failure: "reject", budget_usd_per_month: 0.1 })).status).toBe(200);
    expect((await SELF.fetch(`${BASE}/${a.topic}`, { method: "POST", headers: auth(a.token), body: "again" })).status).toBe(503);
  });

  it("refuses settings moderation cannot use", async () => {
    fakeDba();
    const a = await owner("modbad");
    for (const body of [
      { kind: "moderate", provider: "google", budget_usd_per_month: 0.1 },
      { kind: "moderate", model: "gpt-6-luna", budget_usd_per_month: 0.1 },
      { kind: "moderate", ask: "owner", budget_usd_per_month: 0.1 },
      { kind: "moderate", link: "lnk_0123456789ABCDEF", budget_usd_per_month: 0.1 },
      { kind: "moderate", instructions: "be strict", budget_usd_per_month: 0.1 },
    ]) expect((await put(a.token, a.topic, body)).status).toBe(400);
  });
});
