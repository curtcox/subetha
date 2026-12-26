#!/usr/bin/env node
// SubEtha Chat staging smoke-test runner (docs/chat-operations.md, ^chat-launch-prep).
//
// Exercises the SubEtha Chat launch checklist against a staging/live deployment:
//   1. /v1/status & /v1/chat/mechanisms availability.
//   2. Reserved handle `search` (S5): verifies GET /v1/chat/search routes to cross-workspace
//      search rather than a workspace named `search`.
//   3. Workspace access/creation, temporary public channel creation.
//   4. File upload + post with attachment + thread reply + reaction.
//   5. Full-text search indexing (polls GET /v1/chat/:ws/search until indexed).
//   6. Slash command /remind creation and cleanup.
//   7. Incoming webhook creation, Slack-format POST delivery, and history verification.
//   8. Channel JSON feed creation, fetch verification, and revocation.
//   9. Encrypted channel creation (encrypted: true, private: true) and E2EE key transparency log.
//  10. Optional second-account invite/join/channel-add flow when SUBETHA_SECOND_TOKEN is set.
//  11. Optional operator policy audit check when CHAT_OPERATOR_TOKEN + --test-operator-policy are set.
//
// Usage:
//   SUBETHA_URL=https://staging.subetha.us SUBETHA_TOKEN=se_… \
//     [SUBETHA_SECOND_TOKEN=se_…] [CHAT_OPERATOR_TOKEN=…] \
//     node scripts/chat-smoke.mjs [--workspace handle] [--timeout-ms 30000] [--keep] [--test-operator-policy]
import { isMain, isOn, parseArgs, pollUntil, relayClient, wait } from "./lib/cli.mjs";

/**
 * @param {{
 *   baseUrl: string, token: string, secondToken?: string, operatorToken?: string, testOperatorPolicy?: boolean,
 *   workspace?: string, timeoutMs?: number, pollIntervalMs?: number, keep?: boolean, runId?: string,
 *   fetchImpl?: import("./lib/cli.mjs").Fetch, sleep?: (ms: number) => Promise<void>,
 * }} options
 */
export async function runChatSmoke({
  baseUrl,
  token,
  secondToken,
  operatorToken,
  testOperatorPolicy = false,
  workspace,
  timeoutMs = 30_000,
  pollIntervalMs = 500,
  keep = false,
  runId = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
  fetchImpl = globalThis.fetch,
  sleep = wait,
}) {
  if (!token) throw new Error("SUBETHA_TOKEN is required");
  const base = baseUrl.replace(/\/+$/, "");

  const api = relayClient({ baseUrl: base, token, fetchImpl });

  // 1. Health / status & chat mechanisms registry.
  const statusRes = await api("/v1/status", {}, null);
  if (!statusRes.ok || statusRes.data?.ok !== true) {
    throw new Error(`GET /v1/status failed (${statusRes.status}): ${statusRes.text}`);
  }
  const mechRes = await api("/v1/chat/mechanisms", {}, null);
  if (!mechRes.ok || !Array.isArray(mechRes.data?.mechanisms) || mechRes.data.mechanisms.length === 0) {
    throw new Error(`GET /v1/chat/mechanisms failed (${mechRes.status}): ${mechRes.text}`);
  }

  // 2. S5: Verify /v1/chat/search routes to cross-workspace search (not a workspace named `search`).
  const s5Res = await api(`/v1/chat/search?q=${encodeURIComponent(`smoke_s5_${runId}`)}`);
  if (!s5Res.ok || !Array.isArray(s5Res.data?.results) || !Array.isArray(s5Res.data?.searched)) {
    throw new Error(`GET /v1/chat/search S5 check failed (${s5Res.status}): ${s5Res.text}`);
  }

  // Resolve account handle & workspace.
  /** @type {string | undefined} */
  let ws = workspace?.replace(/^@/, "");
  if (!ws) {
    const acct = await api("/v1/account");
    if (!acct.ok || !acct.data?.handle) {
      throw new Error(`GET /v1/account failed (${acct.status}): ${acct.text}`);
    }
    ws = acct.data.handle;
  }
  if (!ws) throw new Error("the workspace has no name");
  const wsEnc = encodeURIComponent(ws);
  const safeId = runId.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 20);
  const chName = `smoke-${safeId}`;
  const e2eeChName = `smoke-e2ee-${safeId}`;
  const marker = `chatsmoke_${runId}`;

  let createdWorkspace = false;
  let createdChannel = false;
  let createdE2eeChannel = false;
  let webhookId = null;
  let feedId = null;
  let reminderId = null;
  let inviteId = null;
  let secondHandle = null;

  /** @type {{ base_url: string, workspace: string, run_id: string, steps: Record<string, { ok: boolean } & Record<string, unknown>> }} */
  const summary = {
    base_url: base,
    workspace: ws,
    run_id: runId,
    steps: {},
  };

  try {
    // 3. Ensure workspace exists (reuse if already created, create if 404).
    const existingWs = await api(`/v1/chat/${wsEnc}`);
    if (existingWs.status === 404) {
      const mkWs = await api("/v1/chat/workspaces", { method: "POST", json: { workspace: ws, name: `Smoke ${ws}` } });
      if (!mkWs.ok) throw new Error(`POST /v1/chat/workspaces failed (${mkWs.status}): ${mkWs.text}`);
      createdWorkspace = true;
    } else if (!existingWs.ok) {
      throw new Error(`GET /v1/chat/${wsEnc} failed (${existingWs.status}): ${existingWs.text}`);
    }
    summary.steps.workspace = { ok: true, created: createdWorkspace, s5_search_route: true };

    // Optional operator policy round-trip check.
    if (testOperatorPolicy) {
      if (!operatorToken) throw new Error("CHAT_OPERATOR_TOKEN is required when --test-operator-policy is set");
      const current = mechRes.data.mechanisms.find((/** @type {{ id: string }} */ m) => m.id === "link_unfurl");
      const restoreState = current?.set_at ? current.operator : null;
      const putRes = await api(
        "/v1/chat/operator/policy",
        {
          method: "PUT",
          headers: { "x-operator-token": operatorToken },
          json: { mechanisms: { link_unfurl: restoreState }, reason: `chat-smoke ${runId}` },
        },
        null,
      );
      if (!putRes.ok) throw new Error(`PUT /v1/chat/operator/policy failed (${putRes.status}): ${putRes.text}`);
      summary.steps.operator_policy = { ok: true };
    }

    // Create temporary smoke channel.
    const mkCh = await api(`/v1/chat/${wsEnc}/channels`, {
      method: "POST",
      json: { name: chName, description: `Automated smoke test ${runId}` },
    });
    if (!mkCh.ok) throw new Error(`POST channel ${chName} failed (${mkCh.status}): ${mkCh.text}`);
    createdChannel = true;

    // 4. Upload file, post with attachment, reply in thread, react.
    const fileBytes = new TextEncoder().encode(`SubEtha chat smoke attachment ${runId}\n`);
    const upload = await api(`/v1/chat/${wsEnc}/uploads?name=smoke.txt`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: fileBytes,
    });
    if (!upload.ok || !upload.data?.url) {
      throw new Error(`POST upload failed (${upload.status}): ${upload.text}`);
    }
    const post = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}/messages`, {
      method: "POST",
      json: {
        message: `Smoke root message ${marker}`,
        content_type: "text/x-subetha-markdown",
        attachments: [{ url: upload.data.url, name: upload.data.name ?? "smoke.txt", type: upload.data.type ?? "text/plain", size: upload.data.size ?? fileBytes.length }],
      },
    });
    if (!post.ok || !post.data?.id) throw new Error(`POST root message failed (${post.status}): ${post.text}`);
    const rootId = post.data.id;

    const reply = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}/messages`, {
      method: "POST",
      json: { message: `Smoke thread reply ${marker}`, thread: rootId, content_type: "text/x-subetha-markdown" },
    });
    if (!reply.ok || !reply.data?.id) throw new Error(`POST reply failed (${reply.status}): ${reply.text}`);

    const react = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}/messages/${encodeURIComponent(rootId)}/reactions/thumbsup`, {
      method: "PUT",
    });
    if (!react.ok) throw new Error(`PUT reaction failed (${react.status}): ${react.text}`);

    summary.steps.messaging = { ok: true, upload_id: upload.data.id, root_id: rootId, reply_id: reply.data.id };

    // 5. Search (poll until outbox flushes to SearchDO).
    const hit = await pollUntil(async () => {
      const sr = await api(`/v1/chat/${wsEnc}/search?q=${encodeURIComponent(marker)}`);
      if (!sr.ok) throw new Error(`GET search failed (${sr.status}): ${sr.text}`);
      const results = sr.data?.results ?? [];
      return results.find((/** @type {{ id: string }} */ r) => r.id === rootId) ?? null;
    }, { timeoutMs, intervalMs: pollIntervalMs, label: "search index hit", sleep });
    summary.steps.search = { ok: true, hit_id: hit.id };

    // 6. Run /remind command and clean up the reminder.
    const remCmd = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}/commands`, {
      method: "POST",
      json: { text: `/remind in 20m smoke reminder ${runId}` },
    });
    if (!remCmd.ok || remCmd.data?.error) {
      throw new Error(`POST /remind command failed (${remCmd.status}): ${remCmd.text}`);
    }
    const remList = await api(`/v1/chat/${wsEnc}/me/reminders`);
    if (remList.ok && Array.isArray(remList.data?.reminders)) {
      const found = remList.data.reminders.find((/** @type {{ text?: string }} */ r) => String(r.text ?? "").includes(runId));
      if (found?.id) reminderId = found.id;
    }
    summary.steps.remind = { ok: true, reminder_id: reminderId };

    // 7. Create incoming webhook, fire Slack-compatible payload, verify history.
    const hook = await api(`/v1/chat/${wsEnc}/webhooks`, {
      method: "POST",
      json: { direction: "incoming", channel: chName, name: `Smoke ${runId}` },
    });
    if (!hook.ok || !hook.data?.id || !hook.data?.url) {
      throw new Error(`POST incoming webhook failed (${hook.status}): ${hook.text}`);
    }
    webhookId = hook.data.id;
    const hookText = `Smoke webhook ${marker}`;
    const fire = await api(hook.data.url, { method: "POST", json: { text: hookText } }, null);
    if (!fire.ok) throw new Error(`POST webhook URL failed (${fire.status}): ${fire.text}`);

    const hist = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}/messages?limit=20`);
    if (!hist.ok || !(hist.data?.messages ?? []).some((/** @type {{ message?: string }} */ m) => String(m.message ?? "").includes(hookText))) {
      throw new Error(`incoming webhook message not found in channel history (${hist.status}): ${hist.text}`);
    }
    summary.steps.incoming_webhook = { ok: true, webhook_id: webhookId };

    // 8. Create JSON feed and fetch it.
    const feed = await api(`/v1/chat/${wsEnc}/feeds`, {
      method: "POST",
      json: { scope: "room", channel: chName, title: `Smoke ${runId}` },
    });
    if (!feed.ok || !feed.data?.id || !feed.data?.urls?.json) {
      throw new Error(`POST feed failed (${feed.status}): ${feed.text}`);
    }
    feedId = feed.data.id;
    const feedDoc = await api(feed.data.urls.json, {}, null);
    if (!feedDoc.ok || !Array.isArray(feedDoc.data?.items) || !feedDoc.data.items.some((/** @type {{ content_text?: string }} */ i) => String(i.content_text ?? "").includes(marker))) {
      throw new Error(`GET JSON feed verification failed (${feedDoc.status}): ${feedDoc.text}`);
    }
    summary.steps.feed = { ok: true, feed_id: feedId, item_count: feedDoc.data.items.length };

    // 9. Create encrypted channel and inspect E2EE key transparency log.
    const e2eeCh = await api(`/v1/chat/${wsEnc}/channels`, {
      method: "POST",
      json: { name: e2eeChName, encrypted: true, description: `Smoke E2EE ${runId}` },
    });
    if (!e2eeCh.ok || e2eeCh.data?.encrypted !== true || e2eeCh.data?.private !== true) {
      throw new Error(`POST encrypted channel failed (${e2eeCh.status}): ${e2eeCh.text}`);
    }
    createdE2eeChannel = true;
    const keyLog = await api(`/v1/chat/${wsEnc}/e2ee/log`);
    if (!keyLog.ok || !Array.isArray(keyLog.data?.entries)) {
      throw new Error(`GET /e2ee/log failed (${keyLog.status}): ${keyLog.text}`);
    }
    summary.steps.encrypted_channel = { ok: true, channel: e2eeChName, key_log_entries: keyLog.data.entries.length };

    // 10. Optional second-account invite + join + encrypted channel membership.
    if (secondToken) {
      const secondAcct = await api("/v1/account", {}, secondToken);
      if (!secondAcct.ok || !secondAcct.data?.handle) {
        throw new Error(`second account GET /v1/account failed (${secondAcct.status}): ${secondAcct.text}`);
      }
      secondHandle = secondAcct.data.handle;
      const inv = await api(`/v1/chat/${wsEnc}/invites`, {
        method: "POST",
        json: { role: "member", max_uses: 1, expires_in_s: 3600 },
      });
      if (!inv.ok || !inv.data?.code) throw new Error(`POST invite failed (${inv.status}): ${inv.text}`);
      inviteId = inv.data.id;

      const joined = await api(`/v1/chat/${wsEnc}/join`, {
        method: "POST",
        json: { code: inv.data.code },
      }, secondToken);
      // 409 already a member is acceptable on a reused staging workspace.
      if (!joined.ok && joined.status !== 409) {
        throw new Error(`second account POST /join failed (${joined.status}): ${joined.text}`);
      }
      const addE2ee = await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(e2eeChName)}/members`, {
        method: "POST",
        json: { handle: secondHandle },
      });
      if (!addE2ee.ok) throw new Error(`add second account to E2EE channel failed (${addE2ee.status}): ${addE2ee.text}`);
      summary.steps.second_account = { ok: true, handle: secondHandle, joined_new: joined.ok };
    }
  } finally {
    if (!keep) {
      if (reminderId) await api(`/v1/chat/${wsEnc}/me/reminders/${encodeURIComponent(reminderId)}`, { method: "DELETE" }).catch(() => {});
      if (feedId) await api(`/v1/chat/${wsEnc}/feeds/${encodeURIComponent(feedId)}`, { method: "DELETE" }).catch(() => {});
      if (webhookId) await api(`/v1/chat/${wsEnc}/webhooks/${encodeURIComponent(webhookId)}`, { method: "DELETE" }).catch(() => {});
      if (inviteId) await api(`/v1/chat/${wsEnc}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }).catch(() => {});
      if (secondHandle && summary.steps.second_account?.joined_new) {
        await api(`/v1/chat/${wsEnc}/members/${encodeURIComponent(secondHandle)}`, { method: "DELETE" }).catch(() => {});
      }
      if (createdE2eeChannel) await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(e2eeChName)}`, { method: "DELETE" }).catch(() => {});
      if (createdChannel) await api(`/v1/chat/${wsEnc}/channels/${encodeURIComponent(chName)}`, { method: "DELETE" }).catch(() => {});
      if (createdWorkspace) await api(`/v1/chat/${wsEnc}`, { method: "DELETE" }).catch(() => {});
    }
  }

  return summary;
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args.url ?? process.env.SUBETHA_URL ?? "https://staging.subetha.us";
  const token = args.token ?? process.env.SUBETHA_TOKEN;
  const secondToken = args["second-token"] ?? process.env.SUBETHA_SECOND_TOKEN;
  const operatorToken = args["operator-token"] ?? process.env.CHAT_OPERATOR_TOKEN;
  if (!token) {
    console.error("Usage: SUBETHA_URL=https://staging.subetha.us SUBETHA_TOKEN=se_… node scripts/chat-smoke.mjs [--workspace handle] [--timeout-ms 30000] [--keep] [--test-operator-policy]");
    process.exit(1);
  }
  runChatSmoke({
    baseUrl,
    token,
    secondToken,
    operatorToken,
    testOperatorPolicy: isOn(args["test-operator-policy"]),
    workspace: args.workspace,
    timeoutMs: args["timeout-ms"] ? Number(args["timeout-ms"]) : 30_000,
    keep: isOn(args.keep),
  }).then(
    (summary) => console.log(JSON.stringify(summary, null, 2)),
    (err) => { console.error(err?.stack ?? String(err)); process.exit(1); },
  );
}
