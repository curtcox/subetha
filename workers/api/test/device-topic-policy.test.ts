import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dbaDevice, dbaFetch, linkDba } from "./dba.ts";
import { auth, BASE, bootstrap } from "./helpers.ts";

describe("DBA subscriber policy readback", () => {
  it("reads only an owned, granted topic and never gains topic administration", async () => {
    const owner = await bootstrap("policyreader", 1), other = await bootstrap("policyother", 1);
    const topic = "@policyreader/inbox", otherTopic = "@policyother/inbox";
    for (const [name, token] of [[topic, owner.token], [otherTopic, other.token]] as const) {
      expect((await SELF.fetch(`${BASE}/v1/topics/${encodeURIComponent(name)}`, {
        method: "PUT", headers: auth(token), body: JSON.stringify({ policy: { public_read: false, retention_s: 600 } }),
      })).status).toBe(201);
    }
    const account = await linkDba(owner.account_id);
    const device = await dbaDevice(account, { grants: [{ actions: ["subetha:subscribe"], resources: [topic] }] });
    const read = await dbaFetch(device, `/v1/topics/${encodeURIComponent(topic)}`);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ name: topic, owner: owner.account_id, policy: { public_read: false, retention_s: 600 } });
    expect((await dbaFetch(device, "/v1/topics")).status).toBe(403);
    expect((await dbaFetch(device, `/v1/topics/${encodeURIComponent(topic)}`, { method: "PUT", body: "{}" })).status).toBe(403);
    expect((await dbaFetch(device, `/v1/topics/${encodeURIComponent(topic)}`, { method: "DELETE" })).status).toBe(403);
    const unrelated = await dbaDevice(account, { grants: [{ actions: ["subetha:subscribe"], resources: ["@policyreader/other"] }] });
    expect((await dbaFetch(unrelated, `/v1/topics/${encodeURIComponent(topic)}`)).status).toBe(403);
    const cross = await dbaDevice(account, { grants: [{ actions: ["subetha:subscribe"], resources: [otherTopic] }] });
    expect((await dbaFetch(cross, `/v1/topics/${encodeURIComponent(otherTopic)}`)).status).toBe(404);
  });
});
