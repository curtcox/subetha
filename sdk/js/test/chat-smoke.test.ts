import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { parseArgs, runChatSmoke } from "../../../scripts/chat-smoke.mjs";

function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

describe("SubEtha Chat staging smoke runner (^chat-launch-prep)", () => {
  it("parses CLI flags cleanly", () => {
    expect(parseArgs(["--workspace", "acme", "--timeout-ms=15000", "--keep", "--test-operator-policy"])).toEqual({
      workspace: "acme",
      "timeout-ms": "15000",
      keep: "1",
      "test-operator-policy": "1",
    });
  });

  it("runs all chat launch smoke checks end to end and cleans up created resources", async () => {
    const deleted: string[] = [];
    const messages: Record<string, unknown>[] = [];
    let searchPolls = 0;
    let operatorPutCalled = false;
    let reminderText = "";
    const channels = new Set<string>();
    const members = new Set<string>(["alice"]);
    let workspaceExists = false;

    const fetchImpl: typeof fetch = async (input, init = {}) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init.method ?? "GET").toUpperCase();
      const headers = new Headers(init.headers);
      const auth = headers.get("authorization") ?? "";
      const path = url.pathname;

      if (method === "GET" && path === "/v1/status") return jsonRes({ ok: true });
      if (method === "GET" && path === "/v1/chat/mechanisms") {
        return jsonRes({ version: 1, mechanisms: [{ id: "link_unfurl", operator: "forbid" }] });
      }
      if (method === "GET" && path === "/v1/chat/search") {
        return jsonRes({ results: [], searched: [], skipped: [] });
      }
      if (method === "GET" && path === "/v1/account") {
        return jsonRes({ handle: auth.includes("tok_bob") ? "bob" : "alice" });
      }
      if (method === "GET" && path === "/v1/chat/alice") {
        return workspaceExists ? jsonRes({ workspace: "alice" }) : jsonRes({ error: "not_found" }, 404);
      }
      if (method === "POST" && path === "/v1/chat/workspaces") {
        workspaceExists = true;
        return jsonRes({ workspace: { workspace: "alice" }, general: { name: "general" } }, 201);
      }
      if (method === "DELETE" && path === "/v1/chat/alice") {
        workspaceExists = false;
        deleted.push("workspace:alice");
        return jsonRes({ deleted: true, topics: 2 });
      }
      if (method === "PUT" && path === "/v1/chat/operator/policy") {
        expect(headers.get("x-operator-token")).toBe("op_secret");
        operatorPutCalled = true;
        return jsonRes({ version: 1, mechanisms: [{ id: "link_unfurl", operator: "forbid" }] });
      }
      if (method === "POST" && path === "/v1/chat/alice/channels") {
        const body = JSON.parse(String(init.body ?? "{}")) as { name: string; encrypted?: boolean };
        channels.add(body.name);
        return jsonRes({ name: body.name, private: !!body.encrypted, encrypted: !!body.encrypted }, 201);
      }
      if (method === "DELETE" && path.startsWith("/v1/chat/alice/channels/")) {
        const name = path.slice("/v1/chat/alice/channels/".length);
        channels.delete(name);
        deleted.push(`channel:${name}`);
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/chat/alice/uploads") {
        return jsonRes({ id: "upl_1", name: "smoke.txt", type: "text/plain", size: 42, url: "https://staging.subetha.us/file/upl_1" }, 201);
      }
      if (method === "POST" && /^\/v1\/chat\/alice\/channels\/[^/]+\/messages$/.test(path)) {
        const body = JSON.parse(String(init.body ?? "{}")) as { message: string; thread?: string };
        const id = body.thread ? "msg_reply" : "msg_root";
        messages.push({ id, message: body.message, thread: body.thread });
        return jsonRes({ id, message: body.message }, 201);
      }
      if (method === "GET" && /^\/v1\/chat\/alice\/channels\/[^/]+\/messages$/.test(path)) {
        return jsonRes({ messages, has_more: false });
      }
      if (method === "PUT" && /\/reactions\/thumbsup$/.test(path)) {
        return jsonRes({ id: "react_1" });
      }
      if (method === "GET" && path === "/v1/chat/alice/search") {
        searchPolls++;
        return jsonRes({ results: searchPolls >= 2 ? [{ id: "msg_root", snippet: "Smoke root" }] : [], has_more: false });
      }
      if (method === "POST" && /\/commands$/.test(path)) {
        const body = JSON.parse(String(init.body ?? "{}")) as { text: string };
        reminderText = body.text;
        return jsonRes({ command: "remind", ephemeral: "Reminder set" });
      }
      if (method === "GET" && path === "/v1/chat/alice/me/reminders") {
        return jsonRes({ reminders: [{ id: "rem_1", text: reminderText }] });
      }
      if (method === "DELETE" && path === "/v1/chat/alice/me/reminders/rem_1") {
        deleted.push("reminder:rem_1");
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/chat/alice/webhooks") {
        return jsonRes({ id: "wh_1", direction: "incoming", url: "https://staging.subetha.us/hooks/in/wh_1" }, 201);
      }
      if (method === "POST" && path === "/hooks/in/wh_1") {
        const body = JSON.parse(String(init.body ?? "{}")) as { text: string };
        messages.push({ id: "msg_hook", message: body.text });
        return jsonRes({ id: "msg_hook" }, 201);
      }
      if (method === "DELETE" && path === "/v1/chat/alice/webhooks/wh_1") {
        deleted.push("webhook:wh_1");
        return jsonRes({ deleted: true });
      }
      if (method === "POST" && path === "/v1/chat/alice/feeds") {
        return jsonRes({ id: "feed_1", urls: { json: "https://staging.subetha.us/v1/chat/feeds/feed_1.json" } }, 201);
      }
      if (method === "GET" && path === "/v1/chat/feeds/feed_1.json") {
        return jsonRes({ items: messages.map((m) => ({ id: m.id, content_text: m.message })) });
      }
      if (method === "DELETE" && path === "/v1/chat/alice/feeds/feed_1") {
        deleted.push("feed:feed_1");
        return jsonRes({ revoked: true });
      }
      if (method === "GET" && path === "/v1/chat/alice/e2ee/log") {
        return jsonRes({ entries: [], head: null });
      }
      if (method === "POST" && path === "/v1/chat/alice/invites") {
        return jsonRes({ id: "inv_id_1", code: "inv_abc123" }, 201);
      }
      if (method === "DELETE" && path === "/v1/chat/alice/invites/inv_id_1") {
        deleted.push("invite:inv_id_1");
        return jsonRes({ revoked: true });
      }
      if (method === "POST" && path === "/v1/chat/alice/join") {
        members.add("bob");
        return jsonRes({ handle: "bob", role: "member" }, 201);
      }
      if (method === "DELETE" && path === "/v1/chat/alice/members/bob") {
        members.delete("bob");
        deleted.push("member:bob");
        return jsonRes({ removed: true });
      }
      if (method === "POST" && /^\/v1\/chat\/alice\/channels\/smoke-e2ee-.*\/members$/.test(path)) {
        return jsonRes({ added: true }, 201);
      }
      return jsonRes({ error: "unhandled", method, path }, 500);
    };

    const summary = await runChatSmoke({
      baseUrl: "https://staging.subetha.us",
      token: "tok_alice",
      secondToken: "tok_bob",
      operatorToken: "op_secret",
      testOperatorPolicy: true,
      runId: "r42",
      timeoutMs: 2000,
      pollIntervalMs: 1,
      fetchImpl,
      sleep: async () => {},
    });

    expect(operatorPutCalled).toBe(true);
    expect(summary.steps.workspace).toEqual({ ok: true, created: true, s5_search_route: true });
    expect(summary.steps.operator_policy).toEqual({ ok: true });
    expect(summary.steps.messaging).toMatchObject({ ok: true, root_id: "msg_root", reply_id: "msg_reply" });
    expect(summary.steps.search).toEqual({ ok: true, hit_id: "msg_root" });
    expect(summary.steps.remind).toEqual({ ok: true, reminder_id: "rem_1" });
    expect(summary.steps.incoming_webhook).toEqual({ ok: true, webhook_id: "wh_1" });
    expect(summary.steps.feed).toMatchObject({ ok: true, feed_id: "feed_1" });
    expect(summary.steps.encrypted_channel).toMatchObject({ ok: true, key_log_entries: 0 });
    expect(summary.steps.second_account).toEqual({ ok: true, handle: "bob", joined_new: true });

    expect(deleted).toEqual(expect.arrayContaining([
      "reminder:rem_1",
      "feed:feed_1",
      "webhook:wh_1",
      "invite:inv_id_1",
      "member:bob",
      "channel:smoke-e2ee-r42",
      "channel:smoke-r42",
      "workspace:alice",
    ]));
  });

  it("fails fast if /v1/chat/search does not route to cross-workspace search (S5)", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/v1/status") return jsonRes({ ok: true });
      if (url.pathname === "/v1/chat/mechanisms") return jsonRes({ version: 1, mechanisms: [{ id: "search", operator: "allow" }] });
      if (url.pathname === "/v1/chat/search") return jsonRes({ workspace: "search" });
      return jsonRes({}, 500);
    };

    await expect(
      runChatSmoke({ baseUrl: "https://staging.subetha.us", token: "tok_alice", fetchImpl }),
    ).rejects.toThrow(/S5 check failed/);
  });
});
