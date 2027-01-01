// Agent browsers (devicebasedauth.org STATUS B17 VX13; its src/services/agent-traffic.js): an agent
// browser (ChatGPT agent, Google's agents) may read and use a signed-in session, but the sensitive
// actions stay with the person on their own device: signing in, account settings, API tokens,
// enrolling devices, devicebasedauth.org links, delivery endpoints and integrations that receive
// messages or hold secrets, and deposits. Revoking and deleting stay open. The same rule holds on
// all four sites.
//
// Refusing needs no proof of which agent it is: a request carrying Web Bot Auth headers
// (Signature-Agent, or a Signature-Input tagged web-bot-auth) or that Cloudflare marks as a verified
// bot is treated as an agent whether or not its signature verifies, so nothing is fetched to
// refuse. The name is the one it claims, used only in the message. Unsigned agents look like any
// browser and are not caught here.
import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "./errors";

/** Agents that sign with Web Bot Auth, by their Signature-Agent origin. */
const KNOWN_AGENTS: Readonly<Record<string, string>> = Object.freeze({
  "https://chatgpt.com": "ChatGPT agent",
  "https://agent.bot.goog": "Google agent",
});

/** Routes refused to agent browsers: [method, path pattern]. */
const SENSITIVE_ROUTES: ReadonlyArray<readonly [string, RegExp]> = Object.freeze([
  ["POST", /^\/v1\/account$/], ["PATCH", /^\/v1\/account$/],
  ["PUT", /^\/v1\/account\/handles\/[^/]+$/],
  ["POST", /^\/v1\/billing\/checkout$/],
  ["POST", /^\/v1\/tokens$/],
  ["POST", /^\/v1\/devices\/dba$/],
  // Approving a chat bridge makes it a device that decrypts the member's encrypted rooms (chat/bridges.ts).
  ["POST", /^\/v1\/chat\/bridge-requests\/[^/]+\/approve$/],
  ["POST", /^\/v1\/dba\/signin\/(start|finish)$/],
  ["POST", /^\/v1\/dba\/link(\/(start|finish))?$/],
  ["POST", /^\/v1\/clerk\/link$/], ["POST", /^\/v1\/app-sessions(\/code)?$/],
  ["POST", /^\/v1\/account\/confirm(\/finish)?$/], ["POST", /^\/v1\/account\/moves(\/[^/]+\/accept)?$/], ["DELETE", /^\/v1\/account\/moves\/[^/]+$/],
  ["POST", /^\/v1\/endpoints$/], ["POST", /^\/v1\/endpoints\/[^/]+\/verify$/], ["PATCH", /^\/v1\/endpoints\/[^/]+$/],
  ["POST", /^\/v1\/slack\/bindings$/],
  ["POST", /^\/v1\/ingest-sources$/], ["POST", /^\/v1\/ingest-sources\/[^/]+\/secret$/],
  ["POST", /^\/v1\/push\/credentials$/], ["PATCH", /^\/v1\/push\/credentials\/[^/]+$/],
  ["POST", /^\/v1\/voice\/credentials$/], ["POST", /^\/v1\/voice\/credentials\/[^/]+\/finish$/],
  ["POST", /^\/v1\/voice\/sessions$/], ["POST", /^\/v1\/voice\/sessions\/[^/]+\/(connect|join)$/],
] as const);

export function isSensitive(method: string, path: string): boolean {
  return SENSITIVE_ROUTES.some(([m, p]) => m === method && p.test(path));
}

/** { agent, name } for agent traffic (agent: a known Signature-Agent origin, else null), or null. */
export function agentOf(request: Request): { agent: string | null; name: string } | null {
  const raw = request.headers.get("signature-agent");
  const tagged = /;\s*tag="web-bot-auth"/.test(request.headers.get("signature-input") ?? "");
  const category = (request as Request & { cf?: { verifiedBotCategory?: string } }).cf?.verifiedBotCategory;
  if (raw === null && !tagged && !category) return null;
  const claimed = /"(https:\/\/[^"]{1,200})"/.exec(raw ?? "")?.[1];
  const agent = claimed && Object.hasOwn(KNOWN_AGENTS, claimed) ? claimed : null;
  return { agent, name: agent ? KNOWN_AGENTS[agent]! : "an agent browser" };
}

/** Throw 403 forbidden (code agent_not_allowed) when an agent browser asks for a sensitive route. */
export function refuseSensitiveToAgents(request: Request): void {
  const path = new URL(request.url).pathname;
  if (!isSensitive(request.method, path)) return;
  const agent = agentOf(request);
  if (!agent) return;
  throw new ApiError("forbidden", `${agent.agent ? agent.name : "An agent browser"} cannot do this for you; open subetha.us yourself to finish it`, { code: "agent_not_allowed" });
}

// The agent a request comes from, for audit rows written while it runs (audit() in accounts.ts).
const via = new AsyncLocalStorage<string>();

/** The claimed name of the agent browser whose request is running, if any. */
export function agentVia(): string | undefined {
  return via.getStore();
}

/** Run the rest of the request with its agent's name (if any) available to agentVia(). */
export function runForAgent<T>(request: Request, fn: () => Promise<T>): Promise<T> {
  const agent = agentOf(request);
  return agent ? via.run(agent.name, fn) : fn();
}
