// `subetha handles`: list held handles, quote price/availability, and claim an additional handle (^handle-claim-ui).
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";

interface Call { method: string; path: string }

function runHandles(args: string[], opts: {
  account?: Record<string, unknown>;
  quote?: Record<string, unknown>;
  claim?: Record<string, unknown>;
  ask?: (q: string) => Promise<string>;
} = {}) {
  const out: string[] = [], err: string[] = [], calls: Call[] = [];
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname });
    if (url.pathname === "/v1/account") {
      return Response.json(opts.account ?? { id: "acc_1", handle: "alice", other_handles: ["team"], balance_usd_micros: 1_000_000, tier: "standard" });
    }
    if (url.pathname.startsWith("/v1/account/handles/") && method === "GET") {
      const handle = decodeURIComponent(url.pathname.slice("/v1/account/handles/".length));
      return Response.json(opts.quote ?? { handle, owned: false, available: true, price_usd_micros: 10 });
    }
    if (url.pathname.startsWith("/v1/account/handles/") && method === "PUT") {
      const handle = decodeURIComponent(url.pathname.slice("/v1/account/handles/".length));
      return Response.json(opts.claim ?? { handle, charged_usd_micros: 10 });
    }
    return Response.json({ error: "not_found", message: url.pathname }, { status: 404 });
  }) as unknown as typeof fetch;

  return main(["handles", ...args], {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    ask: opts.ask,
    env: { SUBETHA_TOKEN: "se_admin_test", SUBETHA_URL: "https://relay.test" },
    readConfig: async () => ({}),
    writeConfig: async () => {},
    fetch: fetchMock,
  }, async () => "").then((code) => ({ code, out, err: err.join("\n"), calls }));
}

describe("subetha handles", () => {
  it("lists primary and additional handles in text and JSON", async () => {
    const plain = await runHandles(["list"]);
    expect(plain.code).toBe(0);
    expect(plain.out).toEqual(["@alice (primary)", "@team"]);

    const json = await runHandles(["--json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out[0]!)).toEqual({ handle: "alice", other_handles: ["team"], handles: ["alice", "team"] });
  });

  it("quotes availability and price, normalizing leading @", async () => {
    const avail = await runHandles(["quote", "@acme"]);
    expect(avail.code).toBe(0);
    expect(avail.out[0]).toContain("@acme is available for $0.000010");
    expect(avail.out[0]).toContain("can't be renamed");
    expect(avail.calls).toEqual([{ method: "GET", path: "/v1/account/handles/acme" }]);

    const owned = await runHandles(["quote", "team"], { quote: { handle: "team", owned: true, available: false, price_usd_micros: 0 } });
    expect(owned.code).toBe(0);
    expect(owned.out[0]).toBe("@team is already yours");

    const taken = await runHandles(["quote", "taken"], { quote: { handle: "taken", owned: false, available: false, price_usd_micros: 10 } });
    expect(taken.code).toBe(0);
    expect(taken.out[0]).toContain("unavailable");
  });

  it("shows price and non-renamable warning before claiming interactively", async () => {
    const prompts: string[] = [];
    const declined = await runHandles(["claim", "@acme"], {
      ask: async (q) => { prompts.push(q); return "n"; },
    });
    expect(declined.code).toBe(1);
    expect(prompts[0]).toContain("$0.000010");
    expect(prompts[0]).toContain("can't be renamed");
    expect(declined.err).toContain("Not claimed.");
    expect(declined.calls).toEqual([{ method: "GET", path: "/v1/account/handles/acme" }]);

    const accepted = await runHandles(["claim", "@acme"], {
      ask: async () => "yes",
    });
    expect(accepted.code).toBe(0);
    expect(accepted.out[0]).toBe("claimed @acme (charged $0.000010)");
    expect(accepted.calls).toEqual([
      { method: "GET", path: "/v1/account/handles/acme" },
      { method: "PUT", path: "/v1/account/handles/acme" },
    ]);
  });

  it("supports --dry-run, --yes / -y, and requires --yes non-interactively", async () => {
    const dry = await runHandles(["claim", "acme", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out[0]).toContain("@acme is available for $0.000010");
    expect(dry.calls).toEqual([{ method: "GET", path: "/v1/account/handles/acme" }]);

    const nonInteractive = await runHandles(["claim", "acme"]);
    expect(nonInteractive.code).toBe(1);
    expect(nonInteractive.err).toContain("$0.000010");
    expect(nonInteractive.err).toContain("--yes");
    expect(nonInteractive.calls).toEqual([{ method: "GET", path: "/v1/account/handles/acme" }]);

    const forced = await runHandles(["claim", "acme", "-y", "--json"]);
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.out[0]!)).toEqual({ handle: "acme", charged_usd_micros: 10 });
    expect(forced.calls).toEqual([
      { method: "GET", path: "/v1/account/handles/acme" },
      { method: "PUT", path: "/v1/account/handles/acme" },
    ]);
  });

  it("handles already-owned and unavailable handles cleanly on claim", async () => {
    const owned = await runHandles(["claim", "team", "--yes"], {
      quote: { handle: "team", owned: true, available: false, price_usd_micros: 0 },
    });
    expect(owned.code).toBe(0);
    expect(owned.out[0]).toBe("@team is already yours");
    expect(owned.calls).toEqual([{ method: "GET", path: "/v1/account/handles/team" }]);

    const taken = await runHandles(["claim", "taken", "--yes"], {
      quote: { handle: "taken", owned: false, available: false, price_usd_micros: 10 },
    });
    expect(taken.code).toBe(2);
    expect(taken.err).toContain("unavailable");
    expect(taken.calls).toEqual([{ method: "GET", path: "/v1/account/handles/taken" }]);
  });
});
