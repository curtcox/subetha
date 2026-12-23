// Problem reports (REPORTS_PLAN.md): anyone may send one, only the owner's side may read it.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { base64urlEncode, generateSealingKey, isSealedReport, MAX_REPORT_BYTES, newReportId, openSealed, sealingKeyId, sealTo, type SealingPublicJwk } from "@subetha/sdk/protocol";
import { describe, expect, it } from "vitest";
import { accountStub } from "../src/durable/account.ts";
import { topicStub } from "../src/durable/topic.ts";
import { ownReports } from "../src/report-policy.ts";
import { addressBlock } from "../src/report-routes.ts";
import type { Env } from "../src/types.ts";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import prices from "@subetha/pricing/prices.json";
import { measureDoRows } from "./rows.ts";
import { auth, balance, BASE, bootstrap, price } from "./helpers.ts";

const e = env as unknown as Env;
const DAY = 86_400_000;
const newDevice = () => base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
type Sender = { device: string; ip: string; token?: string };
const stranger = (ip = `203.0.113.${1 + Math.floor(Math.random() * 250)}`): Sender => ({ device: newDevice(), ip });

async function setup(handle: string, reports: Record<string, unknown> = {}, credit = 1) {
  const owner = await bootstrap(handle, credit), topic = `@${handle}/reports`, keys = await generateSealingKey();
  const put = (policy: Record<string, unknown>, name = topic) => SELF.fetch(`${BASE}/v1/topics/${encodeURIComponent(name)}`, { method: "PUT", headers: auth(owner.token), body: JSON.stringify({ policy }) });
  expect((await put({ reports: { keys: [keys.publicJwk], ...reports } })).status).toBe(201);
  return { owner, topic, keys, put };
}

async function body(topic: string, key: SealingPublicJwk, text: string, extra: Record<string, unknown> = {}) {
  return { topic, id: newReportId(), kid: await sealingKeyId(key), sealed: await sealTo(key, text), ...extra };
}

const post = (from: Sender, b: Record<string, unknown>) => SELF.fetch(`${BASE}/v1/reports`, {
  method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": from.ip, ...(from.token ? auth(from.token) : {}) }, body: JSON.stringify({ device: from.device, ...b }),
});
const read = (token: string | null, topic: string, id = "", init: RequestInit = {}) =>
  SELF.fetch(`${BASE}/v1/reports${id && `/${id}`}?topic=${encodeURIComponent(topic)}`, { ...init, headers: token ? auth(token) : {} });
const token = async (owner: string, scopes: string[], extra = {}) => (await (await SELF.fetch(`${BASE}/v1/tokens`, { method: "POST", headers: auth(owner), body: JSON.stringify({ name: "t", scopes, ...extra }) })).json()) as { id: string; token: string };
/** Moves what the topic remembers `ms` into the past. */
const age = (topic: string, ms: number) => runInDurableObject(e.TOPIC.get(e.TOPIC.idFromName(topic)), async (_o, state) => {
  state.storage.sql.exec("UPDATE report_sent SET at = at - ?", ms);
  state.storage.sql.exec("UPDATE reports SET expires = expires - ?", Math.floor(ms / 1000));
});

describe("sending and reading", () => {
  it("takes a stranger's report, which only the owner's key opens", async () => {
    const { owner, topic, keys } = await setup("repsend");
    const secret = "the app stopped at step 3", b = await body(topic, keys.publicJwk, secret);
    const r = await post(stranger(), b);
    expect(r.status).toBe(201);
    const sent = (await r.json()) as { id: string; expires: number };
    expect(Object.keys(sent).sort()).toEqual(["expires", "id"]);
    expect(Math.abs(sent.expires - (Date.now() / 1000 + 30 * 86400))).toBeLessThan(60);

    const list = (await (await read(owner.token, topic)).json()) as { reports: Record<string, unknown>[]; next: null };
    expect(list).toMatchObject({ reports: [{ id: b.id, kid: b.kid, handled: false, size: b.sealed.length }], next: null });
    expect(list.reports[0]).not.toHaveProperty("sealed");
    const one = (await (await read(owner.token, topic, b.id)).json()) as { sealed: string };
    expect(await openSealed(keys.privateJwk, one.sealed)).toBe(secret);
    await expect(openSealed((await generateSealingKey()).privateJwk, one.sealed)).rejects.toThrow();

    // Nothing the relay keeps holds the text, the device's name or the address.
    const from = { device: newDevice(), ip: "198.51.100.77" };
    expect((await post(from, await body(topic, keys.publicJwk, secret))).status).toBe(201);
    const kept = await runInDurableObject(e.TOPIC.get(e.TOPIC.idFromName(topic)), async (_o, state) =>
      JSON.stringify(["reports", "report_sent", "kv", "messages", "traces"].map((t) => state.storage.sql.exec(`SELECT * FROM ${t}`).toArray())));
    for (const s of [secret, from.device, from.ip]) expect(kept).not.toContain(s);
  });

  it("holds a full report", async () => {
    const { topic, keys } = await setup("repfull");
    expect((await post(stranger(), await body(topic, keys.publicJwk, "x".repeat(MAX_REPORT_BYTES)))).status).toBe(201);
    expect((await post(stranger(), await body(topic, keys.publicJwk, "x".repeat(MAX_REPORT_BYTES + 4096)))).status).toBe(413);
  });

  it("lets no sender read, list or count, even with an account or a publish token", async () => {
    const { owner, topic, keys } = await setup("repsecret");
    const other = await bootstrap("repother", 1), from = stranger(), b = await body(topic, keys.publicJwk, "hi");
    expect((await post(from, b)).status).toBe(201);
    const publisher = await token(owner.token, [`publish:${topic}`]);
    for (const [who, status] of [[null, 401], [other.token, 403], [publisher.token, 403]] as const) {
      expect((await read(who, topic)).status).toBe(status);
      expect((await read(who, topic, b.id)).status).toBe(status);
      expect((await read(who, `${topic}`, `${b.id}/handled`, { method: "POST" })).status).toBe(status);
      expect([401, 403, 404]).toContain((await read(who, topic, b.id, { method: "DELETE" })).status);
    }
    expect((await read(owner.token, topic, b.id)).status).toBe(200);
    // A report is not a message: a subscriber sees nothing.
    const poll = await SELF.fetch(`${BASE}/${topic}/json?poll=1&since=all`, { headers: auth(owner.token) });
    expect(await poll.text()).not.toContain(b.id);
  });

  it("gives a read key one topic, no publishing, and nothing once it is taken back", async () => {
    const { owner, topic, keys } = await setup("repreader");
    const second = "@repreader/second", b = await body(topic, keys.publicJwk, "hi");
    expect((await SELF.fetch(`${BASE}/v1/topics/${encodeURIComponent(second)}`, { method: "PUT", headers: auth(owner.token), body: JSON.stringify({ policy: { reports: { keys: [keys.publicJwk] } } }) })).status).toBe(201);
    await post(stranger(), b);
    const reader = await token(owner.token, [`subscribe:${topic}`]);
    expect((await read(reader.token, topic, b.id)).status).toBe(200);
    expect(await (await read(reader.token, topic, `${b.id}/handled`, { method: "POST" })).json()).toEqual({ id: b.id, handled: true });
    expect(((await (await read(reader.token, topic)).json()) as { reports: { handled: boolean }[] }).reports[0]!.handled).toBe(true);
    expect((await read(reader.token, second)).status).toBe(403);
    expect((await read(reader.token, topic, b.id, { method: "DELETE" })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/${topic}`, { method: "POST", headers: auth(reader.token), body: "x" })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/v1/tokens/${reader.id}`, { method: "DELETE", headers: auth(owner.token) })).status).toBeLessThan(300);
    expect((await read(reader.token, topic)).status).toBe(401);
  });

  it("pages, deletes and exports", async () => {
    const { owner, topic, keys } = await setup("reppage", { per_hour: 10 });
    const from = stranger(), ids: string[] = [];
    for (let i = 0; i < 3; i++) { const b = await body(topic, keys.publicJwk, `n${i}`); ids.unshift(b.id); expect((await post(from, b)).status).toBe(201); }
    const page = async (q: string) => (await (await SELF.fetch(`${BASE}/v1/reports?topic=${encodeURIComponent(topic)}${q}`, { headers: auth(owner.token) })).json()) as { reports: { id: string }[]; next: number | null };
    const first = await page("&limit=2");
    expect(first.reports.map((r) => r.id)).toEqual(ids.slice(0, 2));
    expect((await page(`&limit=2&before=${first.next}`))).toMatchObject({ reports: [{ id: ids[2] }], next: null });
    expect((await SELF.fetch(`${BASE}/v1/reports?topic=${encodeURIComponent(topic)}&limit=-1`, { headers: auth(owner.token) })).status).toBe(400);
    expect((await read(owner.token, topic, ids[0], { method: "DELETE" })).status).toBe(200);
    expect((await read(owner.token, topic, ids[0])).status).toBe(404);
    const out = (await (await SELF.fetch(`${BASE}/v1/export`, { headers: auth(owner.token) })).json()) as { reports: Record<string, { sealed: string }[]> };
    expect(await openSealed(keys.privateJwk, out.reports[topic]![0]!.sealed)).toBe("n1");
  });

  it("writes no more rows for a report, start to end, than its price counts", async () => {
    const { topic, keys } = await setup("reprows");
    await post(stranger(), await body(topic, keys.publicJwk, "first")); // makes the topic's own counters
    const b = await body(topic, keys.publicJwk, "hi");
    const { doRows } = await measureDoRows(async () => {
      expect((await post(stranger(), b)).status).toBe(201);
    });
    // Its later deletion: the report, its two indexes and its two sender counts.
    const counted = Math.round((prices.skus.report.components_nanos as { do_rows_written: number }).do_rows_written / 1000);
    expect(doRows + 5).toBeLessThanOrEqual(counted);
  });

  it("forgets reports when their time is up, and senders after a day", async () => {
    const { owner, topic, keys } = await setup("repexpire", { retention_days: 2 });
    const b = await body(topic, keys.publicJwk, "old");
    await post(stranger(), b);
    await age(topic, 3 * DAY);
    expect((await read(owner.token, topic, b.id)).status).toBe(404);
    await runInDurableObject(e.TOPIC.get(e.TOPIC.idFromName(topic)), async (o, state) => {
      await (o as unknown as { alarm(): Promise<void> }).alarm();
      for (const t of ["reports", "report_sent"]) expect(state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()).toEqual([]);
    });
  });
});

describe("what is refused", () => {
  it("stores nothing that isn't sealed to one of the topic's keys", async () => {
    const { topic, keys, owner } = await setup("repsealed");
    const good = await body(topic, keys.publicJwk, "hi"), [, , iv, text, tag] = good.sealed.split(".");
    const other = await body(topic, (await generateSealingKey()).publicJwk, "hi");
    const head = (h: unknown) => base64urlEncode(new TextEncoder().encode(JSON.stringify(h)));
    const header = JSON.parse(atob(good.sealed.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const bad = [
      { ...good, sealed: "plain text" },
      { ...good, sealed: `${head({ ...header, note: "my password is x" })}..${iv}.${text}.${tag}` },
      { ...good, sealed: `${head({ ...header, epk: { ...(header.epk as object), d: "x" } })}..${iv}.${text}.${tag}` },
      { ...good, sealed: `${head({ alg: "none", enc: "A256GCM", epk: header.epk })}..${iv}.${text}.${tag}` },
      { ...good, kid: other.kid }, other, { ...good, id: "R-1" }, { ...good, kid: 7 },
    ];
    for (const b of bad) expect((await post(stranger(), b)).status, JSON.stringify(b).slice(0, 60)).toBe(400);
    expect((await post({ device: "me", ip: "203.0.113.1" }, good)).status).toBe(400);
    expect(isSealedReport(good.sealed)).toBe(true);
    expect(((await (await read(owner.token, topic)).json()) as { reports: unknown[] }).reports).toEqual([]);
  });

  it("takes reports only where the owner turned them on, and keeps what came when they are turned off", async () => {
    const { owner, topic, keys, put } = await setup("repoff");
    const b = await body(topic, keys.publicJwk, "hi");
    await post(stranger(), b);
    expect((await put({ public_publish: true })).status).toBe(200);
    expect((await post(stranger(), await body(topic, keys.publicJwk, "hi"))).status).toBe(404);
    expect((await post(stranger(), await body("@repoff/none", keys.publicJwk, "hi"))).status).toBe(404);
    expect((await read(owner.token, topic, b.id)).status).toBe(200);
    expect((await put({ paused: true, reports: { keys: [keys.publicJwk] } })).status).toBe(200);
    expect((await post(stranger(), await body(topic, keys.publicJwk, "hi"))).status).toBe(403);
  });

  it("refuses a setting strangers could read past, or that isn't a public key", async () => {
    const { owner, topic, keys, put } = await setup("repconf");
    const on = { keys: [keys.publicJwk] };
    expect((await put({ public_read: true, reports: on })).status).toBe(400);
    expect((await put({ reports: on }, `t_${"a".repeat(26)}`)).status).toBe(400);
    for (const reports of [{}, { keys: [] }, { keys: [keys.privateJwk] }, { keys: Array(5).fill(keys.publicJwk) }, { ...on, per_hour: 0 }, { ...on, retention_days: 91 }, { ...on, other: 1 },
      { keys: [{ ...keys.publicJwk, y: keys.publicJwk.x }] }]) expect((await put({ reports })).status, JSON.stringify(reports).slice(0, 60)).toBe(400);
    // A device that may set policies can't turn reports on, or open a reports topic to everyone.
    const device = await dbaDevice(await linkDba(owner.account_id), { grants: [{ actions: ["subetha:topics:setup"], resources: ["@repconf/*"] }] });
    const set = (policy: unknown) => dbaFetch(device, `/v1/topics/${encodeURIComponent(topic)}`, { method: "PUT", body: JSON.stringify({ policy }) });
    expect((await set({ reports: on })).status).toBe(403);
    expect((await set({ public_read: true })).status).toBe(400);
    expect((await set({ retention_s: 600 })).status).toBe(200);
    expect((await topicStub(e, topic).getMeta())!.policy.reports).toEqual(on);
  });
});

describe("limits", () => {
  it("lets one device send 5 an hour and 20 a day, and says when to try again", async () => {
    const { topic, keys } = await setup("replimit");
    const from = stranger(), send = async () => post(from, await body(topic, keys.publicJwk, "hi"));
    for (let i = 0; i < 5; i++) expect((await send()).status).toBe(201);
    const no = await send();
    expect(no.status).toBe(429);
    expect(Number(no.headers.get("retry-after"))).toBeGreaterThan(3500);
    expect(Number(no.headers.get("retry-after"))).toBeLessThanOrEqual(3600);
    expect((await no.json())).toMatchObject({ error: "rate_limited", message: "you can send 5 reports an hour and 20 a day" });
    for (let h = 1; h < 4; h++) { await age(topic, 3_600_001); for (let i = 0; i < 5; i++) expect((await send()).status).toBe(201); }
    await age(topic, 3_600_001);
    const day = await send();
    expect(day.status).toBe(429);
    expect(Number(day.headers.get("retry-after"))).toBeGreaterThan(19 * 3600);
  });

  it("counts a report once however often it is sent, and refuses other content under its number", async () => {
    const { owner, topic, keys } = await setup("repretry", { per_hour: 1 });
    const from = stranger(), b = await body(topic, keys.publicJwk, "hi"), before = await balance(owner.token);
    const first = await (await post(from, b)).json(), cost = before - (await balance(owner.token));
    expect(cost).toBeGreaterThanOrEqual(price("report"));
    expect(await (await post(from, b)).json()).toEqual(first);
    expect(before - (await balance(owner.token))).toBe(cost);
    expect((await post(from, { ...(await body(topic, keys.publicJwk, "other")), id: b.id })).status).toBe(409);
    const together = await body(topic, keys.publicJwk, "twice"), one = stranger();
    expect((await Promise.all([post(one, together), post(one, together)])).map((r) => r.status)).toContain(201);
    expect(before - (await balance(owner.token))).toBe(2 * cost);
  });

  it("holds the limit when reports are sent together", async () => {
    const { topic, keys } = await setup("reprace");
    const from = stranger(), bodies = await Promise.all(Array.from({ length: 9 }, () => body(topic, keys.publicJwk, "hi")));
    const statuses = (await Promise.all(bodies.map((b) => post(from, b)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
  });

  it("counts devices on one address apart, and stops a browser that keeps clearing itself at the address limit", async () => {
    const { topic, keys } = await setup("repaddr", { per_hour: 1, address_per_day: 3 });
    const ip = "2001:db8:1:200::1", send = async (at: string) => (await post({ device: newDevice(), ip: at }, await body(topic, keys.publicJwk, "hi"))).status;
    for (let i = 0; i < 3; i++) expect(await send(ip)).toBe(201);
    expect(await send(ip)).toBe(429);
    expect(await send("2001:db8:1:2ff:9::9")).toBe(429); // the same /56
    expect(await send("2001:db8:1:300::1")).toBe(201);
  });

  it("stops at the owner's daily cap for reports, whoever sends", async () => {
    const one = price("report") + 40;
    const { owner, topic, keys } = await setup("repcap", { daily_cap_micros: one * 2 });
    const before = await balance(owner.token);
    let last = 201, n = 0;
    while (last === 201 && n < 10) { last = (await post(stranger(`198.51.100.${n + 1}`), await body(topic, keys.publicJwk, "hi"))).status; if (last === 201) n++; }
    expect(last).toBe(429);
    expect(n).toBeGreaterThan(0);
    expect(before - (await balance(owner.token))).toBeLessThanOrEqual(one * 2);
  });

  it("gives back the place when the owner can't pay", async () => {
    const { topic, keys } = await setup("repbroke", { per_hour: 1 }, 0);
    const from = stranger(), b = await body(topic, keys.publicJwk, "hi");
    for (let i = 0; i < 2; i++) expect((await post(from, b)).status).toBe(402);
  });

  it("lets a sender with an account go on past the free number, only by asking and paying", async () => {
    const { owner, topic, keys } = await setup("reppaid", { per_hour: 1 });
    const sender = await bootstrap("repsender", 1), poor = await bootstrap("reppoor", 0);
    const from = { ...stranger(), token: sender.token };
    expect((await post(from, await body(topic, keys.publicJwk, "free"))).status).toBe(201);
    expect((await balance(sender.token))).toBe(1_000_000);
    expect((await post({ ...from, device: newDevice() }, await body(topic, keys.publicJwk, "over"))).status).toBe(429); // the account is counted, not the device
    const owned = await balance(owner.token);
    expect((await post(from, await body(topic, keys.publicJwk, "paid", { pay: true }))).status).toBe(201);
    expect(await balance(sender.token)).toBeLessThan(1_000_000);
    expect(await balance(owner.token)).toBe(owned);
    const charges = (await accountStub(e, sender.account_id).entries(0, 100)).filter((x) => x.ref.startsWith("report:"));
    expect(charges).toHaveLength(1);
    // A credential that can't publish here can't spend here either.
    const narrow = await token(sender.token, ["subscribe:@repsender/x"]);
    expect((await post({ ...from, token: narrow.token }, await body(topic, keys.publicJwk, "no", { pay: true }))).status).toBe(429);
    const broke = { ...stranger(), token: poor.token };
    expect((await post(broke, await body(topic, keys.publicJwk, "free"))).status).toBe(201);
    expect((await post(broke, await body(topic, keys.publicJwk, "over", { pay: true }))).status).toBe(402);
    // Asking to pay without an account changes nothing.
    const anon = stranger();
    expect((await post(anon, await body(topic, keys.publicJwk, "a", { pay: true }))).status).toBe(201);
    expect((await post(anon, await body(topic, keys.publicJwk, "b", { pay: true }))).status).toBe(429);
  });

  it("groups addresses by what one home gets", () => {
    expect(addressBlock("203.0.113.9")).toBe("203.0.113.9");
    expect(addressBlock("2001:DB8:1:2ab::1")).toBe(addressBlock("2001:db8:1:2ff:1:2:3:4"));
    expect(addressBlock("2001:db8::1")).toBe("2001:db8:0:0/56");
    expect(addressBlock(undefined)).toBe("unknown");
  });
});

describe("reporting problems with the relay itself", () => {
  const key = { kty: "EC", crv: "P-256", x: "A".repeat(43), y: "B".repeat(43) };
  it("names the operator's topic only when it is set and usable, and never a private key", () => {
    expect(ownReports(undefined)).toBeNull();
    expect(ownReports(JSON.stringify({ topic: "@op/reports", key }))).toEqual({ topic: "@op/reports", key, days: 30 });
    expect(ownReports(JSON.stringify({ topic: "@op/reports", key: { ...key, d: "C".repeat(43) } }))).toBeNull();
    for (const bad of ["{", "{}", JSON.stringify({ topic: "not a topic", key }), JSON.stringify({ topic: "@op/reports", key: { kty: "RSA" } }), JSON.stringify({ topic: "@op/reports", key, days: "x" })]) expect(ownReports(bad), bad).toBeNull();
  });
  it("is in /v1/config, off by default", async () => {
    expect(await (await SELF.fetch(`${BASE}/v1/config`)).json()).toMatchObject({ reports: null });
  });
});
