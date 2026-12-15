import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { signJws } from "../src/vendor/devicebasedauth/jose.js";
import { credentialRevoked } from "../src/transform-keys.ts";
import type { Env } from "../src/types.ts";
import { DBA_ISSUER, dbaConnector, dbaDevice, dbaFetch, dbaSigner, linkDba, publishStatus } from "./dba.ts";
import { auth, BASE, bootstrap, publish } from "./helpers.ts";

const E = env as unknown as Env;

async function signedRevocationEvent(credentials: Array<{ cid: string; status: { uri: string; idx: number }; exp: number }>) {
  const signer = await dbaSigner();
  return signJws(
    { typ: "dba-event+jwt", kid: signer.kid },
    {
      iss: DBA_ISSUER,
      aud: "subetha.us",
      iat: Math.floor(Date.now() / 1000),
      jti: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
      type: "credentials.revoked",
      credentials,
    },
    signer.key,
  );
}

describe("prompt revocation (^prompt-revocation, PRINCIPLES.md §10.2)", () => {
  it("closes active WebSocket streams immediately when their API token is revoked, leaving other tokens open", async () => {
    const a = await bootstrap("tokrev", 1);
    const mkTok = async (name: string) => {
      const r = await SELF.fetch(`${BASE}/v1/tokens`, {
        method: "POST",
        headers: auth(a.token, { "content-type": "application/json" }),
        body: JSON.stringify({ name, scopes: ["subscribe:@tokrev/live"] }),
      });
      expect(r.status).toBe(201);
      return (await r.json()) as { id: string; token: string };
    };
    const t1 = await mkTok("revoked-sub");
    const t2 = await mkTok("kept-sub");
    expect((await publish("@tokrev/live", "seed", auth(a.token))).status).toBe(200);

    const r1 = await SELF.fetch(`${BASE}/@tokrev/live/ws`, { headers: { ...auth(t1.token), upgrade: "websocket" } });
    const r2 = await SELF.fetch(`${BASE}/@tokrev/live/ws`, { headers: { ...auth(t2.token), upgrade: "websocket" } });
    expect(r1.status).toBe(101);
    expect(r2.status).toBe(101);
    const ws1 = r1.webSocket!;
    const ws2 = r2.webSocket!;
    ws1.accept();
    ws2.accept();

    const closed1 = new Promise<{ code: number; reason: string }>((resolve) => {
      ws1.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
    });
    const got2: string[] = [];
    const gotAfterRevoke = new Promise<void>((resolve) => {
      ws2.addEventListener("message", (ev) => {
        const m = JSON.parse(String(ev.data)) as { event?: string; message?: string };
        if (m.message) {
          got2.push(m.message);
          if (m.message === "after-revoke") resolve();
        }
      });
    });

    // Revoke t1: ws1 must close promptly with 4403, while ws2 stays connected.
    const del = await SELF.fetch(`${BASE}/v1/tokens/${t1.id}`, { method: "DELETE", headers: auth(a.token) });
    expect(del.status).toBe(200);
    const ev1 = await closed1;
    expect(ev1.code).toBe(4403);
    expect(ev1.reason).toBe("token revoked");

    // ws2 still receives subsequent publishes.
    expect((await publish("@tokrev/live", "after-revoke", auth(a.token))).status).toBe(200);
    await gotAfterRevoke;
    expect(got2).toContain("after-revoke");
    ws2.close();
  });

  it("fans out POST /v1/dba/events credentials.revoked immediately to connectorAuth and transform-keys", async () => {
    const a = await bootstrap("evfanout", 1);
    const dbaAccount = await linkDba(a.account_id);
    const conn = await dbaConnector(dbaAccount);

    // Connector works before revocation.
    const before = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: auth(conn.token, { "content-type": "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(before.status).toBe(200);

    // A separate transform/broker status list URI, currently NOT revoked in CACHE.
    const xfUri = `https://status.dba.test/xf-${crypto.randomUUID()}`;
    await publishStatus(xfUri, false);
    expect(await credentialRevoked(E, xfUri, 0)).toBe(false);

    // Push a signed DBA credentials.revoked webhook WITHOUT modifying the cached status lists.
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const body = await signedRevocationEvent([
      { cid: conn.credentialId, status: { uri: conn.statusUri, idx: 0 }, exp },
      { cid: "crd_transform_1", status: { uri: xfUri, idx: 0 }, exp },
    ]);
    const wh = await SELF.fetch(`${BASE}/v1/dba/events`, { method: "POST", body });
    expect(wh.status).toBe(204);

    // Connector token is rejected IMMEDIATELY via pushedRevocations without waiting for statusTtl.
    const after = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: auth(conn.token, { "content-type": "application/json" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(after.status).toBe(401);

    // Transform/broker credentialRevoked() returns true IMMEDIATELY as well.
    expect(await credentialRevoked(E, xfUri, 0)).toBe(true);
  });

  it("closes open DBA device streams and revokes active transforms/as-me credentials on DELETE /v1/dba/link", async () => {
    const a = await bootstrap("dbaunlink", 1);
    const dbaAccount = await linkDba(a.account_id);
    expect((await publish("@dbaunlink/stream", "hello", auth(a.token))).status).toBe(200);

    // Connect a DBA device over WebSocket.
    const dev = await dbaDevice(dbaAccount);
    const wsRes = await dbaFetch(dev, "/@dbaunlink/stream/ws", { headers: { upgrade: "websocket" } });
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.accept();
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }));
    });

    // Seed an active transform and active as-me endpoint credential belonging to the linked DBA account.
    const now = Date.now();
    await E.DB.prepare(
      "INSERT INTO topic_transforms (topic, account_id, dba_account, state, config, jkt, sealed, cid, exp, created_at, updated_at) VALUES (?, ?, ?, 'active', '{}', 'jkt1', '{}', 'crd_xf', ?, ?, ?)",
    ).bind("@dbaunlink/stream", a.account_id, dbaAccount, Math.floor(now / 1000) + 3600, now, now).run();
    await E.DB.prepare(
      "INSERT INTO endpoints (id, account_id, kind, address, config, verified_at, created_at) VALUES ('end_asm1', ?, 'webhook', 'https://example.test/hook', '{}', ?, ?)",
    ).bind(a.account_id, now, now).run();
    await E.DB.prepare(
      "INSERT INTO endpoint_credentials (endpoint_id, account_id, dba_account, state, access, jkt, sealed, cid, exp, created_at, updated_at) VALUES ('end_asm1', ?, ?, 'active', '{}', 'jkt2', '{}', 'crd_ep', ?, ?, ?)",
    ).bind(a.account_id, dbaAccount, Math.floor(now / 1000) + 3600, now, now).run();

    // Unlink DBA: stream closes promptly, transform and endpoint credential become revoked.
    const unlink = await SELF.fetch(`${BASE}/v1/dba/link`, { method: "DELETE", headers: auth(a.token) });
    expect(unlink.status).toBe(200);

    const ev = await closed;
    expect(ev.code).toBe(4403);
    expect(ev.reason).toBe("devicebasedauth.org account unlinked");

    const xf = await E.DB.prepare("SELECT state FROM topic_transforms WHERE topic = ?").bind("@dbaunlink/stream").first<{ state: string }>();
    expect(xf?.state).toBe("revoked");

    const epCred = await E.DB.prepare("SELECT state FROM endpoint_credentials WHERE endpoint_id = 'end_asm1'").first<{ state: string }>();
    expect(epCred?.state).toBe("revoked");
    const ep = await E.DB.prepare("SELECT verified_at FROM endpoints WHERE id = 'end_asm1'").first<{ verified_at: number | null }>();
    expect(ep?.verified_at).toBeNull();
  });
});
