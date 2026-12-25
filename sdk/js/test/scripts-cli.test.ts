// What the staging and load scripts share (scripts/lib/cli.mjs).
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module without type declarations
import { isOn, parseArgs, pollUntil, relayClient } from "../../../scripts/lib/cli.mjs";

describe("the scripts' shared helpers", () => {
  it("parses --k v, --k=v and bare flags", () => {
    expect(parseArgs(["--handle", "alice", "--delay1=3", "stray", "--url=https://x.test/?a=b", "--keep-topics", "--port", "9000", "--dry"])).toEqual({
      handle: "alice", delay1: "3", url: "https://x.test/?a=b", "keep-topics": "1", port: "9000", dry: "1",
    });
    expect([isOn("1"), isOn("true"), isOn("0"), isOn(undefined)]).toEqual([true, true, false, false]);
  });

  it("polls until something is answered, and throws on timeout", async () => {
    let n = 0;
    const res = await pollUntil(() => (++n >= 3 ? "ready" : null), { timeoutMs: 100, intervalMs: 1, sleep: async () => {} });
    expect(res).toBe("ready");
    await expect(pollUntil(() => null, { timeoutMs: 0, intervalMs: 1, label: "never", sleep: async () => {} })).rejects.toThrow(/waiting for never/);
  });

  it("calls a relay as its token, as another, or as nobody", async () => {
    const seen: { url: string; auth: string | null; type: string | null; body: unknown }[] = [];
    const api = relayClient({
      baseUrl: "https://relay.test", token: "se_a",
      fetchImpl: async (url: string, init: RequestInit) => {
        const h = new Headers(init.headers);
        seen.push({ url, auth: h.get("authorization"), type: h.get("content-type"), body: init.body });
        return new Response(url.endsWith("/text") ? "plain" : "{\"ok\":true}", { status: 201 });
      },
    });
    expect(await api("/v1/x", { method: "POST", json: { a: 1 } })).toEqual({ status: 201, ok: true, data: { ok: true }, text: "{\"ok\":true}" });
    expect((await api("https://relay.test/text", {}, "se_b")).data).toEqual({ raw: "plain" });
    await api("/v1/y", {}, null);
    expect(seen).toEqual([
      { url: "https://relay.test/v1/x", auth: "Bearer se_a", type: "application/json", body: "{\"a\":1}" },
      { url: "https://relay.test/text", auth: "Bearer se_b", type: null, body: undefined },
      { url: "https://relay.test/v1/y", auth: null, type: null, body: undefined },
    ]);
  });
});
