import { describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { discoverTokenEndpoint, normalizeResourceUrl, parseArgs, runDoubleRefreshCheck } from "../../../scripts/mcp-double-refresh.mjs";

function jsonRes(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

describe("nightly MCP double-refresh check (^mcp-nightly-script)", () => {
  it("parses CLI args and enforces /mcp resource path", () => {
    expect(parseArgs(["--url", "https://staging.subetha.us", "--stagger-ms=100"])).toEqual({
      url: "https://staging.subetha.us",
      "stagger-ms": "100",
    });
    expect(normalizeResourceUrl("https://staging.subetha.us/")).toBe("https://staging.subetha.us/mcp");
    expect(normalizeResourceUrl("https://staging.subetha.us", "https://staging.subetha.us/mcp")).toBe("https://staging.subetha.us/mcp");
    expect(() => normalizeResourceUrl("https://staging.subetha.us", "https://staging.subetha.us/")).toThrow(/must point to \/mcp/);
  });

  it("discovers DBA token_endpoint, converges two racing refreshes, verifies /mcp, and never leaks tokens in summary", async () => {
    let refreshCalls = 0;
    let mcpCalls = 0;

    const fetchImpl: typeof fetch = async (input, init = {}) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://staging.subetha.us/.well-known/oauth-protected-resource") {
        return jsonRes({ resource: "https://staging.subetha.us/mcp", authorization_servers: ["https://staging.devicebasedauth.org"] });
      }
      if (url === "https://staging.devicebasedauth.org/.well-known/oauth-authorization-server") {
        return jsonRes({ issuer: "https://staging.devicebasedauth.org", token_endpoint: "https://staging.devicebasedauth.org/oauth/token" });
      }
      if (url === "https://staging.devicebasedauth.org/oauth/token") {
        const params = new URLSearchParams(String(init.body ?? ""));
        expect(params.get("grant_type")).toBe("refresh_token");
        expect(params.get("refresh_token")).toBe("rt_initial_secret");
        expect(params.get("client_id")).toBe("cid_staging");
        expect(params.get("resource")).toBe("https://staging.subetha.us/mcp");
        refreshCalls++;
        // Simulates DBA's 120s grace window returning the same successor refresh token to both racing callers.
        return jsonRes({
          access_token: `at_fresh_${refreshCalls}`,
          refresh_token: "rt_next_secret",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      if (url === "https://staging.subetha.us/mcp") {
        const auth = new Headers(init.headers).get("authorization") ?? "";
        expect(auth).toMatch(/^Bearer at_fresh_[12]$/);
        mcpCalls++;
        return jsonRes({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "publish" }, { name: "subscribe" }] } });
      }
      return jsonRes({ error: "unexpected_url", url }, 500);
    };

    const discovered = await discoverTokenEndpoint("https://staging.subetha.us/mcp", { fetchImpl });
    expect(discovered).toEqual({
      issuer: "https://staging.devicebasedauth.org",
      tokenEndpoint: "https://staging.devicebasedauth.org/oauth/token",
    });

    const { summary, nextRefreshToken } = await runDoubleRefreshCheck({
      baseUrl: "https://staging.subetha.us",
      clientId: "cid_staging",
      refreshToken: "rt_initial_secret",
      fetchImpl,
    });

    expect(refreshCalls).toBe(2);
    expect(mcpCalls).toBe(2);
    expect(nextRefreshToken).toBe("rt_next_secret");
    expect(summary).toMatchObject({
      ok: true,
      resource: "https://staging.subetha.us/mcp",
      converged_refresh_tokens: true,
      rotated_refresh_token: true,
      mcp_tools_count: 2,
      mcp_second_token_verified: true,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("rt_initial_secret");
    expect(serialized).not.toContain("rt_next_secret");
    expect(serialized).not.toContain("at_fresh_");
  });

  it("fails cleanly if the second racing refresh is revoked", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://staging.devicebasedauth.org/oauth/token") {
        calls++;
        if (calls === 1) return jsonRes({ access_token: "at_1", refresh_token: "rt_2" });
        return jsonRes({ error: "invalid_grant", error_description: "refresh token revoked" }, 400);
      }
      return jsonRes({}, 500);
    };

    await expect(
      runDoubleRefreshCheck({
        baseUrl: "https://staging.subetha.us",
        tokenEndpoint: "https://staging.devicebasedauth.org/oauth/token",
        clientId: "cid_staging",
        refreshToken: "rt_secret_value",
        fetchImpl,
      }),
    ).rejects.toThrow(/refresh failed \(invalid_grant: refresh token revoked\)/);
  });
});
