// Remote MCP server (Streamable HTTP, JSON responses) at /mcp — agents are devices too (PLAN §6).
// Tools call the public HTTP API in-process with the caller's credentials, so every rule
// (auth, scopes, policies, prepaid charges) applies exactly as it does to any other client.
import { isTopic } from "@subetha/sdk/protocol";
import { handleMcp, inputResponse, McpError, MCP_ERRORS, parseErrorAnswer, resourceNotFound, SUBETHA_MCP_VERSION, type JsonRpcNotification, type McpContext, type McpServerDefinition } from "@subetha/sdk/mcp";
import { parseTraceContext } from "./trace-context.ts";
import { unlinkedConnector } from "./mcp-unlinked.ts";
import type { Env, Principal } from "./types.ts";
import { commandTools, listChatResources, mentionAccepts, mentionAnswer, readChatResource } from "./mcp-chat.ts";
import { complete, getPrompt } from "./mcp-prompts.ts";
import { cancelTask, clientHasTasks, getTask, requireTasks, startTask, TASK_TOOLS, TASK_WAIT_INLINE_MAX_S, TASKS_EXTENSION, updateTask, type TaskDeps } from "./mcp-tasks.ts";
import { COMMAND_OUTPUT } from "./mcp-schemas.ts";
import { eventMethods, MCP_EVENT_CAPABILITY } from "./mcp-events.ts";
import { listTopicResources, readTopicResource, TOPIC_SCHEME } from "./mcp-topics.ts";
import { docsPrompt, docsPrompts, isDocsPrompt } from "./mcp-docs.ts";
import type { Args, Call } from "./mcp-call.ts";
import { TOOLS, DRY_RUN_META, runTool } from "./mcp-tools.ts";
import { inProcess, isMcpStepUpEnabled, STEP_UP_SCOPES, mcpChallenge, mcpHint } from "./mcp-inprocess.ts";
import { MCP_SERVER_DESCRIPTION, serverCard, INSTRUCTIONS, icons, listedPrompts, listedTools, toolResult, runDocsSearch, resultLinks } from "./mcp-server-info.ts";
import { type McpCaller, confirmAbove, stateSecret, mcpCaller, elicitor, urlRequest, confirmRequest, type OptInMechanism, optInsRequest, confirmed, page, RESOURCE_TEMPLATES, confirmation } from "./mcp-elicit.ts";
import type { App } from "./http.ts";

export function registerMcp(app: App) {
  // Protected-resource metadata (naming devicebasedauth.org as the authorization server) is
  // served by connector.ts.
  // A plain GET (a person, an agent's fetch tool) gets a short guide to connecting. An MCP client
  // asking for an SSE stream (Accept: text/event-stream) gets the 405 the spec calls for, with the
  // same guide: this server answers POSTs with JSON and offers no server-initiated stream.
  app.get("/mcp", (c) => {
    const sse = (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
    return c.json(mcpHint(new URL(c.req.url).origin, c.env), sse ? 405 : 200, { allow: "POST", "cache-control": "public, max-age=300" });
  });

  // Discovery (MCP_PLAN.md phase 7): the server card at the recommended <mcp-url>/server-card, and
  // the domain's AI catalog pointing at it (experimental-ext-server-card, SEP-2127).
  app.get("/mcp/server-card", (c) => c.body(JSON.stringify(serverCard(c.env, new URL(c.req.url).origin)), 200, { "content-type": "application/mcp-server-card+json", "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" }));
  app.get("/.well-known/ai-catalog.json", (c) => {
    const origin = c.env.BASE_URL || new URL(c.req.url).origin;
    const host = new URL(origin).host;
    const catalog = { specVersion: "1.0", entries: [{ identifier: `urn:air:${host}:mcp:subetha`, type: "application/mcp-server-card+json", url: `${origin}/mcp/server-card` }] };
    return c.body(JSON.stringify(catalog), 200, { "content-type": "application/ai-catalog+json", "access-control-allow-origin": "*", "cache-control": "public, max-age=3600" });
  });

  app.post("/mcp", async (c) => {
    const authz = c.req.header("authorization");
    const preAuth = c.get("principal");
    // Invalid credentials are rejected (with the same challenge) by the auth middleware.
    if (!authz && (!preAuth || preAuth.kind === "anonymous")) {
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "authentication required" } }, 401, { "www-authenticate": mcpChallenge(new URL(c.req.url).origin) });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      const a = parseErrorAnswer();
      return c.json(a.body, 400);
    }
    const call = inProcess(app, c, preAuth, authz);
    // A devicebasedauth.org client that can't be served yet (connector.ts: account not linked, or
    // AI-client access turned off): it connects and sees the tools, and every call says what to do,
    // so the person reads it in their AI client.
    const notLinked = unlinkedConnector(c.req.raw);
    const notLinkedBody = notLinked ? JSON.parse(await notLinked.toResponse().text()) as Record<string, unknown> : null;
    let stepUpScope: string | null = null;
    const stepUpEligible = preAuth?.kind === "device" && preAuth.dba?.service === "connector";
    const def = mcpDefinition(
      c.env,
      call,
      notLinked ? { message: notLinked.message, body: notLinkedBody! } : null,
      await mcpCaller(preAuth, authz),
      { eligible: stepUpEligible, onStepUp: (scope) => { stepUpScope = scope; } },
      preAuth,
    );
    // Streamable HTTP SSE with `notifications/progress` when the client asks for SSE and sends `_meta.progressToken` on a tool call.
    const wantsSse = (c.req.header("accept") ?? "").toLowerCase().includes("text/event-stream");
    const rawPt = !Array.isArray(body) && body && typeof body === "object" && (body as { method?: unknown }).method === "tools/call"
      ? (body as { params?: { _meta?: { progressToken?: unknown } } }).params?._meta?.progressToken
      : undefined;
    const reqProgressToken = typeof rawPt === "string" || (typeof rawPt === "number" && Number.isFinite(rawPt));
    if (wantsSse && reqProgressToken) {
      const enc = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const emit = (msg: JsonRpcNotification | unknown) => {
            controller.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`));
          };
          try {
            const answer = await handleMcp(def, body, c.req.raw.headers, { onNotification: emit });
            if (answer.body !== null) emit(answer.body);
          } finally {
            controller.close();
          }
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" } });
    }
    const answer = await handleMcp(def, body, c.req.raw.headers);
    if (stepUpScope) {
      return c.json(answer.body, 403, { "www-authenticate": mcpChallenge(new URL(c.req.url).origin, "insufficient_scope", stepUpScope) });
    }
    return answer.body === null ? c.body(null, 202) : c.json(answer.body, answer.status as 200);
  });
}

/**
 * The hosted MCP server for one request (its caller's credentials in `call`), on the shared
 * protocol layer (@subetha/sdk/mcp). `blocked`: a connector that can't be served yet.
 */
function mcpDefinition(
  env: Env,
  call: Call,
  blocked: { message: string; body: Record<string, unknown> } | null,
  caller: McpCaller = { key: "", accountId: null },
  stepUp?: { eligible: boolean; onStepUp: (scope: string) => void },
  who?: Principal,
): McpServerDefinition {
  const principal = caller.key;
  const serverInfo = { name: "subetha", title: "SubEtha", version: SUBETHA_MCP_VERSION, description: MCP_SERVER_DESCRIPTION, websiteUrl: env.BASE_URL || "https://subetha.us", icons: icons(env).relay };
  const base = {
    serverInfo,
    // The tasks extension is offered to 2026-07-28 clients (the protocol layer drops extensions for older ones).
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false }, completions: {}, events: MCP_EVENT_CAPABILITY, extensions: { [TASKS_EXTENSION]: {} } },
    instructions: (blocked ? `Not ready yet: ${blocked.message} Until then every tool call answers with these steps; tell the user. ` : "") + INSTRUCTIONS,
    // Lists depend on who asks (registered commands, channels): private. Templates don't.
    cache: {
      "server/discover": { ttlMs: 300_000, cacheScope: "private" as const },
      "tools/list": { ttlMs: 60_000, cacheScope: "private" as const },
      "resources/list": { ttlMs: 5_000, cacheScope: "private" as const },
      "resources/templates/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
      "resources/read": { ttlMs: 5_000, cacheScope: "private" as const },
      "prompts/list": { ttlMs: 3_600_000, cacheScope: "public" as const },
    },
  };
  if (blocked) {
    return {
      ...base,
      methods: {
        "tools/list": () => ({ tools: listedTools(env) }),
        "prompts/list": () => ({ prompts: listedPrompts(env) }),
        "prompts/get": () => { throw new McpError(MCP_ERRORS.invalidParams, blocked.message, blocked.body); },
        "completion/complete": () => ({ completion: { values: [], total: 0, hasMore: false } }),
        "resources/list": () => ({ resources: [] }),
        "resources/templates/list": () => ({ resourceTemplates: RESOURCE_TEMPLATES }),
        "resources/read": (_p, ctx) => { throw new McpError(ctx.era === "modern" ? MCP_ERRORS.invalidParams : MCP_ERRORS.legacyResourceNotFound, blocked.message, blocked.body); },
        "tools/call": async (p, ctx) => {
          // The docs need no linked account: answer them even here.
          if (p.name === "docs_search") return runDocsSearch(env, (p.arguments ?? {}) as Args);
          // Elicitation-capable clients open the link or settings page right away; a retry that
          // is still blocked gets the steps, as everyone else does.
          const el = await elicitor(await stateSecret(env), principal, p, ctx);
          const links = (blocked.body.links ?? {}) as Record<string, unknown>;
          const url = typeof links.link === "string" ? links.link : typeof links.settings === "string" ? links.settings : typeof links.deposit === "string" ? links.deposit : null;
          if (el.modes.url && url && !el.state) return el.ask({ open: urlRequest(blocked.message, url) });
          return toolResult(blocked.body, true);
        },
      },
    };
  }
  const taskDeps = async (): Promise<TaskDeps | null> => {
    const secret = await stateSecret(env);
    return secret ? {
      env, call, caller: principal, secret,
      finish: async (tool, args, found) => tool === "wait_for_message" ? { message: found } : found ? mentionAnswer(call, String(args.workspace ?? ""), found) : { timeout: true },
      result: (data, isError) => toolResult(data, isError),
      accepts: (tool, args, m) => tool === "wait_for_message" || mentionAccepts(args, m),
    } : null;
  };
  const withTasks = async <T>(ctx: McpContext, taskId: unknown, run: (d: TaskDeps) => Promise<T>): Promise<T> => {
    requireTasks(ctx);
    const d = await taskDeps();
    if (!d) throw new McpError(MCP_ERRORS.invalidParams, "unknown or expired task", { taskId });
    return run(d);
  };
  return {
    ...base,
    methods: {
      ...eventMethods(env, who),
      "prompts/list": async () => ({ prompts: [...listedPrompts(env), ...await docsPrompts(env)] }),
      "prompts/get": (p) => isDocsPrompt(String(p.name ?? "")) ? docsPrompt(env, String(p.name)) : getPrompt(call, String(p.name ?? ""), p.arguments),
      "completion/complete": (p) => complete(call, p),
      "tasks/get": (p, ctx) => withTasks(ctx, p.taskId, (d) => getTask(d, p.taskId)),
      "tasks/cancel": (p, ctx) => withTasks(ctx, p.taskId, (d) => cancelTask(d, p.taskId)),
      "tasks/update": (p, ctx) => withTasks(ctx, p.taskId, (d) => updateTask(d, p.taskId)),
      "tools/list": async (p) => {
        const commands = (await commandTools(call)).map((t) => ({ ...(t as object), icons: icons(env).chat, outputSchema: COMMAND_OUTPUT }));
        const { items, nextCursor } = page([...listedTools(env, who), ...commands], p.cursor);
        return { tools: items, ...(nextCursor ? { nextCursor } : {}) };
      },
      "resources/list": async (p) => {
        const [topics, chat] = await Promise.all([listTopicResources(call), listChatResources(call)]);
        const { items, nextCursor } = page([...topics, ...chat], p.cursor);
        return { resources: items, ...(nextCursor ? { nextCursor } : {}) };
      },
      "resources/templates/list": () => ({ resourceTemplates: RESOURCE_TEMPLATES }),
      "resources/read": async (p, ctx) => {
        const uri = String(p.uri ?? "");
        try {
          return { contents: [uri.startsWith(TOPIC_SCHEME) ? await readTopicResource(call, uri) : await readChatResource(call, uri)] };
        } catch (e) {
          throw resourceNotFound(ctx, uri, `resource not found: ${(e as Error).message}`);
        }
      },
      "tools/call": async (p, ctx) => {
        const name = String(p.name ?? "");
        const args = (p.arguments ?? {}) as Args;
        const meta = p._meta as Record<string, unknown> | undefined;
        if (meta?.[DRY_RUN_META] === true) {
          if (!TOOLS.some((t) => t.name === name && "dryRun" in t)) return toolResult({ error: `${name} cannot be quoted without running it`, code: "dry_run_unsupported" }, true);
          try {
            const quote = (await runTool(name, args, call, true)) as Record<string, unknown>;
            const price = quote?.price_microdollars;
            if (quote?.dry_run !== true || !Number.isSafeInteger(price) || (price as number) < 0) throw new Error("no quote was given");
            return toolResult({ dry_run: true, operation: String(quote.operation ?? name), price_microdollars: price }, false);
          } catch (e) {
            return toolResult((e as Error).message, true);
          }
        }
        // The docs: free, read-only, nothing to confirm or pay for.
        if (name === "docs_search") return runDocsSearch(env, args);
        // A wait longer than a request can hold, from a client with the tasks extension: a task.
        if (TASK_TOOLS.has(name) && Number(args.timeout_s) > TASK_WAIT_INLINE_MAX_S && clientHasTasks(ctx)) {
          if (name === "wait_for_message" && !String(args.topic ?? "").split(",").every(isTopic)) return toolResult("invalid topic", true);
          const d = await taskDeps();
          if (d) {
            try {
              return await startTask(d, name, args);
            } catch (e) {
              return toolResult((e as Error).message, true);
            }
          }
        }
        const el = await elicitor(await stateSecret(env), principal, p, ctx);
        // A retry of a call whose result the person was sent to act on: that result, not a second run.
        if (el.state?.result !== undefined) return toolResult(el.state.result, false, resultLinks(name, args, el.state.result));
        // asked: the retry answers a confirmation; confirmed: one answered before a deposit detour.
        const asked = el.state?.asked;
        const already = el.state?.confirmed;
        const confirmedMaxCostMicros = typeof el.state?.maxCostMicros === "number" && Number.isFinite(el.state.maxCostMicros) ? el.state.maxCostMicros : undefined;
        let effectiveArgs = args;
        const joinOptIns = Array.isArray(el.state?.joinOptIns) ? (el.state.joinOptIns as string[]) : null;
        if (joinOptIns) {
          const r = inputResponse(p, "accept");
          if (!r || r.action !== "accept" || !joinOptIns.every((id) => r.content?.[id] === true)) {
            return toolResult({ error: "the person didn't accept the workspace opt-ins, so nothing was joined", code: "not_confirmed" }, true);
          }
          const prev = Array.isArray(args.accept) ? (args.accept as string[]) : [];
          effectiveArgs = { ...args, accept: [...new Set([...prev, ...joinOptIns])] };
        } else if (already) {
          // confirmed earlier for these very arguments
        } else if (asked) {
          if (!confirmed(p)) return toolResult({ error: "the person didn't confirm, so nothing was done", code: "not_confirmed" }, true);
        } else if (el.modes.form) {
          const ask = await confirmation(name, args, call, () => confirmAbove(env, caller.accountId));
          if (ask) {
            return el.ask(
              { confirm: confirmRequest(ask.message, ask.title) },
              { asked: name, ...(ask.maxCostMicros !== undefined ? { maxCostMicros: ask.maxCostMicros } : {}) },
            );
          }
        }
        try {
          const traceHeaders = parseTraceContext(meta);
          const data = await runTool(name, effectiveArgs, call, false, {
            ...(confirmedMaxCostMicros !== undefined ? { confirmedMaxCostMicros } : {}),
            ...(traceHeaders ? { traceHeaders } : {}),
            ...(ctx.notifyProgress ? { notifyProgress: ctx.notifyProgress } : {}),
          });
          // Approval links: the client opens the page for the person (the member) right away.
          const approval = (data as { approval_url?: unknown } | null)?.approval_url;
          if ((name === "chat_link" || name === "chat_bridge_pair") && el.modes.url && typeof approval === "string") {
            const code = (data as { verification_code?: unknown }).verification_code;
            return el.ask({ approve: urlRequest(`Approve this ${name === "chat_link" ? "AI client acting as" : "chat bridge as a device of"} your SubEtha Chat member${typeof code === "string" ? `; check that the page shows the code ${code}` : ""}.`, approval) }, { result: data });
          }
          return toolResult(data, false, resultLinks(name, effectiveArgs, data));
        } catch (e) {
          const err = e as { status?: number; code?: string; body?: { mechanisms?: OptInMechanism[]; required_scope?: unknown } };
          // RFC 6750 / MCP OAuth step-up (MCP_PLAN.md item 3): gated behind MCP_STEP_UP_ENABLED=true.
          const requiredScope = typeof err.body?.required_scope === "string" ? err.body.required_scope : null;
          if (err.status === 403 && requiredScope && stepUp?.eligible && isMcpStepUpEnabled(env) && STEP_UP_SCOPES.has(requiredScope)) {
            stepUp.onStepUp(requiredScope);
            throw new McpError(-32001, (e as Error).message, { error: "insufficient_scope", scope: requiredScope }, 403);
          }
          // chat_join opt-ins as an elicitation form for modern clients.
          if (name === "chat_join" && !joinOptIns && el.modes.form && err.code === "consent_required" && Array.isArray(err.body?.mechanisms) && err.body.mechanisms.length) {
            const mechs = err.body.mechanisms.filter((m): m is OptInMechanism => !!m && typeof m.id === "string");
            if (mechs.length) return el.ask({ accept: optInsRequest(mechs) }, { joinOptIns: mechs.map((m) => m.id) });
          }
          // Out of credit: the deposit page, then the same call again (nothing was done).
          if (err.status === 402 && el.modes.url && el.state?.deposit === undefined) {
            return el.ask(
              { deposit: urlRequest("Your SubEtha balance is too low for this. Add credit, then continue.", `${env.BASE_URL || "https://subetha.us"}/console/#tab=billing`) },
              {
                deposit: 1,
                ...(asked || already ? { confirmed: asked ?? already } : {}),
                ...(confirmedMaxCostMicros !== undefined ? { maxCostMicros: confirmedMaxCostMicros } : {}),
              },
            );
          }
          return toolResult((e as Error).message, true);
        }
      },
    },
  };
}
