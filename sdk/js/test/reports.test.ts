import { describe, expect, it } from "vitest";
import { generateSealingKey, MAX_REPORT_BYTES, openSealed, REPORT_ID_RE, sealingKeyId, type SealingPublicJwk } from "../src/protocol/index.ts";
import { Reporter, ReportSendError, scrub, type ReporterOptions } from "../src/reports/index.ts";

const jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXNpZ25hdHVyZQ";
/** One of every kind of secret, and the part that must never appear. */
const PLANTED: [string, string][] = [
  [`Authorization: Bearer ${jwt}`, "eyJ"], [`sent Bearer abcdef0123`, "abcdef0123"], [`got token se_live_abcdefgh12`, "abcdefgh12"], ["key dbak_9f8e7d6c5b4a", "9f8e7d6c5b4a"], ["dbae_9f8e7d6c5b4a", "9f8e7d6c5b4a"],
  [`jwe ${jwt}.x.y`, "c2lnbm"], ["Cookie: sid=hunter2; theme=dark", "hunter2"], ["password=hunter2", "hunter2"], ['{"password": "hunter 2 \\" more"}', "more"], ["passphrase: 'correct horse battery'", "horse"],
  ["https://example.com/callback?code=q7w8e9&state=abc", "q7w8e9"], ["https://example.com/app#doc=SGVsbG8", "SGVsbG8"], ["https://alice:hunter2@example.com/x", "hunter2"], ["GET /join?invite=q7w8e9 failed", "q7w8e9"], ["/view#q7w8e9", "q7w8e9"],
  ["at f (https://example.com/a.js?key=q7w8:10:5)", "q7w8"], ['{"kty":"EC","d":"cHJpdmF0ZQ"}', "cHJpdmF0ZQ"], ["-----BEGIN PRIVATE KEY-----\nMIGHAgEA\n-----END PRIVATE KEY-----", "MIGHAgEA"], ["-----BEGIN PRIVATE KEY-----\nMIGHAgEA", "MIGHAgEA"],
  ["your code is 493021", "493021"], ["code 493 021", "493 021"], ["Use sign-in code: ABCD-1234", "ABCD-1234"], ["recovery_code=apple-banana", "apple"], ["ticket: tk1", "tk1"],
  ["topic t_abcdefghijklmnopqrstuvwxyz", "t_abc"], ["AKIAIOSFODNN7EXAMPLE", "IOSFODNN"], ["ghp_abcdefghij0123456789", "ghp_abc"], ["sk-ant-abcdefghij", "abcdefghij"],
  ["mail alice.b@example.co.uk now", "alice"], ["call +1 (314) 555-0123", "555"], ["call 314-555-0123", "555"], ["card 4111 1111 1111 1111", "4111"], ["4111111111111111", "4111"], ["from 203.0.113.9", "203.0"],
  ["id 9f86d081884c7d659a2feaa0c55ad015", "9f86d0"], ["blob aGVsbG8gd29ybGQgaG93IGFyZSB5b3U", "aGVsbG8"], ["data:image/png;base64,iVBORw0", "iVBOR"],
];

describe("scrub", () => {
  it.each(PLANTED)("removes the secret in %j", (text, secret) => {
    expect(scrub(text)).not.toContain(secret);
    expect(scrub(text)).toContain("[removed]");
    expect(scrub(scrub(text))).not.toContain(secret);
  });

  it("keeps what helps", () => {
    for (const s of ["TypeError: x is not a function", "HTTP 503 rate_limited", "Unexpected end of JSON input at position 1234", "2026-12-23T09:06:25.000Z", "Token verification failed.", "handleSubscriptionRenewalFailure", "at open (https://example.com/js/app.js:120:33)", "Error code 404"]) expect(scrub(s)).toBe(s);
    expect(scrub("at f (https://example.com/a.js?v=2:10:5)")).toBe("at f (https://example.com/a.js?[removed]:10:5)");
  });

  it("removes what the app says is secret", () => {
    expect(scrub("circle Tuesday Club, vault Lazarus", [/tuesday club/i, () => ["Lazarus", "", null, "a"]])).toBe("circle [removed], vault [removed]");
  });
});

function reporter(o: Partial<ReporterOptions> & { key: SealingPublicJwk }, answers: (() => Response | Promise<Response>)[] = []) {
  const sent: { url: string; init: RequestInit; body: Record<string, string> }[] = [], saved = new Map<string, string>();
  const r = new Reporter({
    app: "Example", version: "1.2.3", topic: "@example/reports", storage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) },
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url, init, body: JSON.parse(init.body as string) });
      return (answers.shift() ?? (() => Response.json({ id: sent.at(-1)!.body.id, expires: 2_000_000_000 }, { status: 201 })))();
    }) as unknown as typeof fetch, ...o,
  });
  return { r, sent, saved };
}

describe("Reporter", () => {
  it("lets no planted secret into a report, whichever way it came in", async () => {
    // A fixed clock, and the random report number left out: either can hold "555" by chance.
    const { publicJwk } = await generateSealingKey(), { r } = reporter({ key: publicJwk, now: () => Date.UTC(2026, 0, 2) });
    for (const [text, secret] of PLANTED) {
      r.step(text, { why: text, [text]: 1 });
      const e = new TypeError(text); e.stack = `TypeError: ${text}\n    at f (https://example.com/app.js:1:2)`;
      r.error(e, { requestId: text });
      r.error(text);
      r.request({ method: "POST", url: `https://example.com/x?y=${text}`, status: 500, code: text, requestId: text });
      const built = r.build(`I saw ${text}`);
      expect(built.text.replace(built.id, ""), text).not.toContain(secret);
    }
  });

  it("removes what people type, by the name of the detail", async () => {
    const { publicJwk } = await generateSealingKey(), { r } = reporter({ key: publicJwk });
    r.step("saved", { message: "dinner at eight", title: "x", email: "y", accessToken: "z", count: 3, kind: "draft" });
    expect(r.build().report.steps[0]!.detail).toEqual({ message: "[removed]", title: "[removed]", email: "[removed]", accessToken: "[removed]", count: 3, kind: "draft" });
  });

  it("keeps request ids, paths and codes, which find the failure", async () => {
    const { publicJwk } = await generateSealingKey(), { r } = reporter({ key: publicJwk });
    r.request({ method: "post", url: "https://api.example.com/v1/jobs?x=1#y", status: 503, code: "provider_unavailable", requestId: "0b3f0f52-5d5e-4a39-9c5e-1f0c5b8f1a11" });
    expect(r.build().report.requests[0]).toMatchObject({ method: "POST", status: 503, code: "provider_unavailable", request_id: "0b3f0f52-5d5e-4a39-9c5e-1f0c5b8f1a11" });
    expect(r.build().text).toContain("/v1/jobs");
    expect(r.build().text).not.toContain("x=1");
  });

  it("sends nothing and stores nothing until told to, then exactly what was shown", async () => {
    const keys = await generateSealingKey(), { r, sent, saved } = reporter({ key: keys.publicJwk });
    r.step("opened"); r.error(new Error("boom"));
    const built = r.build("It stopped.");
    expect(built.id).toMatch(REPORT_ID_RE);
    expect([sent.length, saved.size]).toEqual([0, 0]);
    r.step("after the preview");
    expect(await r.send(built)).toEqual({ id: built.id, expires: 2_000_000_000 });
    expect(sent[0]!.url).toBe("https://subetha.us/v1/reports");
    expect(sent[0]!.body).toMatchObject({ topic: "@example/reports", id: built.id, kid: await sealingKeyId(keys.publicJwk) });
    expect(Object.keys(sent[0]!.body).sort()).toEqual(["device", "id", "kid", "sealed", "topic"]);
    expect(await openSealed(keys.privateJwk, sent[0]!.body.sealed!)).toBe(built.text);
    expect(new Headers(sent[0]!.init.headers).has("authorization")).toBe(false);
    expect(sent[0]!.init.credentials).toBe("omit");
  });

  it("uses one name per topic, and sends a retry unchanged", async () => {
    const { publicJwk } = await generateSealingKey(), { r, sent, saved } = reporter({ key: publicJwk }, [() => { throw new TypeError("offline"); }]);
    const built = r.build();
    await expect(r.send(built)).rejects.toMatchObject({ code: "unreachable" });
    await r.send(built);
    expect(sent[1]!.body).toEqual(sent[0]!.body);
    await r.send(r.build());
    expect(sent[2]!.body.device).toBe(sent[0]!.body.device);
    expect([...saved.keys()]).toEqual(["subetha-reports:@example/reports"]);
  });

  it("says when to try again, and is off without a topic", async () => {
    const { publicJwk } = await generateSealingKey();
    const { r } = reporter({ key: publicJwk }, [() => Response.json({ error: "rate_limited" }, { status: 429, headers: { "retry-after": "1800" } }), () => Response.json({ error: "topic_paused" }, { status: 403 })]);
    const e = await r.send(r.build()).catch((x: unknown) => x as ReportSendError);
    expect(e).toMatchObject({ code: "rate_limited", retryAfterS: 1800, message: expect.stringContaining("30 minutes") });
    await expect(r.send(r.build())).rejects.toMatchObject({ code: "topic_paused" });
    for (const off of [{ topic: null }, { topic: "" }]) {
      const x = reporter({ key: publicJwk, ...off });
      expect(x.r.enabled).toBe(false);
      await expect(x.r.send(x.r.build())).rejects.toMatchObject({ code: "off" });
      expect(x.sent).toEqual([]);
    }
  });

  it("stays under the size limit by dropping what came first", async () => {
    const { publicJwk } = await generateSealingKey(), { r } = reporter({ key: publicJwk });
    for (let i = 0; i < 300; i++) { r.step(`step ${i} ${"é ".repeat(99)}`, Object.fromEntries(Array.from({ length: 6 }, (_, k) => [`k${k}`, "ü ".repeat(99)]))); }
    for (let i = 0; i < 30; i++) { const e = new Error(`error ${i}`); e.stack = "at place ".repeat(600); r.error(e); }
    const { text, report } = r.build("n ".repeat(9000));
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(report.errors.at(-1)!.message).toBe("error 29");
  });
});
