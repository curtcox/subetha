#!/usr/bin/env node
// Nightly MCP OAuth double-refresh convergence check against staging DBA (MCP_PLAN.md item 2, ^mcp-nightly-script).
//
// Verifies that two concurrent (racing) OAuth 2.0 refresh_token grants using the same refresh
// token against devicebasedauth.org (DBA) both succeed within DBA's 120s grace window without
// revoking the connector grant, and that the resulting access token works on POST /mcp tools/list.
//
// Usage:
//   SUBETHA_URL=https://staging.subetha.us \
//   MCP_STAGING_CLIENT_ID=… MCP_STAGING_REFRESH_TOKEN=… \
//     node scripts/mcp-double-refresh.mjs [--resource https://staging.subetha.us/mcp] [--stagger-ms 0] [--write-refresh-token-file /path]
import { writeFileSync } from "node:fs";
import { isMain, parseArgs, wait } from "./lib/cli.mjs";

/** Validates that the MCP resource URL targets `/mcp` (a bare origin causes DBA refresh failures). @param {string} baseUrl @param {string} [explicitResource] */
export function normalizeResourceUrl(baseUrl, explicitResource) {
  const raw = explicitResource || `${baseUrl.replace(/\/+$/, "")}/mcp`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid MCP resource URL: ${raw}`);
  }
  if (!/^https?:$/i.test(u.protocol)) throw new Error(`MCP resource URL must use http(s): ${raw}`);
  if (u.pathname !== "/mcp") {
    throw new Error(`MCP resource URL must point to /mcp (got ${u.pathname}): ${raw}`);
  }
  return `${u.origin}${u.pathname}`;
}

/**
 * Discovers DBA's token_endpoint from SubEtha's RFC 9728 protected-resource metadata.
 * @param {string} resourceUrl
 * @param {{ fetchImpl?: import("./lib/cli.mjs").Fetch }} [options]
 * @returns {Promise<{ issuer: string, tokenEndpoint: string }>}
 */
export async function discoverTokenEndpoint(resourceUrl, { fetchImpl = globalThis.fetch } = {}) {
  const origin = new URL(resourceUrl).origin;
  const prUrl = `${origin}/.well-known/oauth-protected-resource`;
  const prRes = await fetchImpl(prUrl, { headers: { accept: "application/json" } });
  if (!prRes.ok) throw new Error(`GET ${prUrl} failed (${prRes.status})`);
  const pr = await prRes.json();
  const issuer = Array.isArray(pr?.authorization_servers) ? pr.authorization_servers[0] : null;
  if (!issuer || typeof issuer !== "string") {
    throw new Error(`protected-resource metadata missing authorization_servers: ${JSON.stringify(pr)}`);
  }
  const asUrl = `${issuer.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`;
  const asRes = await fetchImpl(asUrl, { headers: { accept: "application/json" } });
  if (!asRes.ok) throw new Error(`GET ${asUrl} failed (${asRes.status})`);
  const asMeta = await asRes.json();
  if (!asMeta?.token_endpoint || typeof asMeta.token_endpoint !== "string") {
    throw new Error(`authorization-server metadata missing token_endpoint: ${JSON.stringify(asMeta)}`);
  }
  return { issuer, tokenEndpoint: asMeta.token_endpoint };
}

/**
 * Runs one OAuth 2.0 refresh_token exchange. Never includes raw token strings in thrown errors.
 * @param {string} tokenEndpoint
 * @param {{ clientId: string, clientSecret?: string, refreshToken: string, resource: string, fetchImpl: import("./lib/cli.mjs").Fetch }} grant
 */
async function refreshOnce(tokenEndpoint, { clientId, clientSecret, refreshToken, resource, fetchImpl }) {
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    resource,
  });
  if (clientSecret) params.set("client_secret", clientSecret);
  const started = Date.now();
  const res = await fetchImpl(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: params.toString(),
  });
  const ms = Date.now() - started;
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = {}; }
  if (!res.ok || !data?.access_token) {
    const errCode = data?.error ? `${data.error}${data.error_description ? `: ${data.error_description}` : ""}` : `HTTP ${res.status}`;
    throw new Error(`refresh failed (${errCode})`);
  }
  return {
    status: res.status,
    ms,
    accessToken: String(data.access_token),
    refreshToken: data.refresh_token ? String(data.refresh_token) : null,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : null,
    tokenType: String(data.token_type ?? "Bearer"),
  };
}

/** Verifies an access token against POST /mcp tools/list. @param {string} resourceUrl @param {string} accessToken @param {{ fetchImpl: import("./lib/cli.mjs").Fetch }} options */
async function verifyMcpAccess(resourceUrl, accessToken, { fetchImpl }) {
  const res = await fetchImpl(resourceUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = {}; }
  if (!res.ok || data?.error || !Array.isArray(data?.result?.tools)) {
    throw new Error(`POST ${resourceUrl} tools/list failed (HTTP ${res.status}): ${data?.error?.message ?? text.slice(0, 200)}`);
  }
  return { toolCount: data.result.tools.length };
}

/**
 * Executes the double-refresh convergence check:
 * 1. Discovers DBA token endpoint (unless explicitly provided).
 * 2. Fires two racing refresh_token grants with the same refresh token.
 * 3. Asserts both succeed and verifies the resulting access token(s) on POST /mcp tools/list.
 * Returns a secret-free summary plus the newest refresh token (under `nextRefreshToken` in-memory only).
 * @param {{
 *   baseUrl?: string, resource?: string, tokenEndpoint?: string, clientId?: string, clientSecret?: string,
 *   refreshToken?: string, staggerMs?: number, fetchImpl?: import("./lib/cli.mjs").Fetch, sleep?: (ms: number) => Promise<void>,
 * }} options
 */
export async function runDoubleRefreshCheck({
  baseUrl = "https://staging.subetha.us",
  resource,
  tokenEndpoint,
  clientId,
  clientSecret,
  refreshToken,
  staggerMs = 0,
  fetchImpl = globalThis.fetch,
  sleep = wait,
}) {
  if (!clientId) throw new Error("MCP_STAGING_CLIENT_ID is required");
  if (!refreshToken) throw new Error("MCP_STAGING_REFRESH_TOKEN is required");
  const resourceUrl = normalizeResourceUrl(baseUrl, resource);
  const discovered = tokenEndpoint
    ? { issuer: new URL(tokenEndpoint).origin, tokenEndpoint }
    : await discoverTokenEndpoint(resourceUrl, { fetchImpl });

  const p1 = refreshOnce(discovered.tokenEndpoint, { clientId, clientSecret, refreshToken, resource: resourceUrl, fetchImpl });
  const p2 = (async () => {
    if (staggerMs > 0) await sleep(staggerMs);
    return refreshOnce(discovered.tokenEndpoint, { clientId, clientSecret, refreshToken, resource: resourceUrl, fetchImpl });
  })();

  const [r1, r2] = await Promise.all([p1, p2]);
  const mcp1 = await verifyMcpAccess(resourceUrl, r1.accessToken, { fetchImpl });
  const mcp2 = r2.accessToken === r1.accessToken
    ? mcp1
    : await verifyMcpAccess(resourceUrl, r2.accessToken, { fetchImpl });

  const nextRefreshToken = r2.refreshToken ?? r1.refreshToken ?? refreshToken;
  const rotated = nextRefreshToken !== refreshToken;
  const convergedRefreshTokens = Boolean(r1.refreshToken && r2.refreshToken && r1.refreshToken === r2.refreshToken);

  return {
    summary: {
      ok: true,
      resource: resourceUrl,
      issuer: discovered.issuer,
      token_endpoint: discovered.tokenEndpoint,
      refresh_1_ms: r1.ms,
      refresh_2_ms: r2.ms,
      converged_refresh_tokens: convergedRefreshTokens,
      rotated_refresh_token: rotated,
      mcp_tools_count: mcp1.toolCount,
      mcp_second_token_verified: mcp2.toolCount > 0,
    },
    nextRefreshToken,
  };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args.url ?? process.env.SUBETHA_URL ?? "https://staging.subetha.us";
  const clientId = args["client-id"] ?? process.env.MCP_STAGING_CLIENT_ID;
  const clientSecret = args["client-secret"] ?? process.env.MCP_STAGING_CLIENT_SECRET;
  const refreshToken = args["refresh-token"] ?? process.env.MCP_STAGING_REFRESH_TOKEN;
  const outFile = args["write-refresh-token-file"] ?? process.env.MCP_NEXT_REFRESH_TOKEN_FILE;
  if (!clientId || !refreshToken) {
    console.error("Usage: SUBETHA_URL=https://staging.subetha.us MCP_STAGING_CLIENT_ID=… MCP_STAGING_REFRESH_TOKEN=… node scripts/mcp-double-refresh.mjs");
    process.exit(1);
  }
  runDoubleRefreshCheck({
    baseUrl,
    resource: args.resource,
    tokenEndpoint: args["token-endpoint"],
    clientId,
    clientSecret,
    refreshToken,
    staggerMs: args["stagger-ms"] ? Number(args["stagger-ms"]) : 0,
  }).then(
    ({ summary, nextRefreshToken }) => {
      if (outFile && nextRefreshToken) {
        writeFileSync(outFile, nextRefreshToken + "\n", { mode: 0o600 });
      }
      console.log(JSON.stringify(summary, null, 2));
    },
    (err) => {
      console.error(err?.message ?? String(err));
      process.exit(1);
    },
  );
}
