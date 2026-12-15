import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildDocsIndex, driftProblems, manifestProblems } from "../docs-index.mjs";

const repo = join(import.meta.dirname, "../../..");
const built = buildDocsIndex();
const json = (name: string) => JSON.parse(built.files.get(name) ?? "null");
const head = json("manifest.json");
const parts: { entries: { id: string; url: string; kind: string; [k: string]: unknown }[] }[] = head.shards ? head.shards.map((p: string) => json(p.replace(/^\/docs\//, ""))) : [head];
const entries = parts.flatMap((part) => part.entries);
const ids = new Set(entries.map((e) => e.id));

describe("federated docs manifest and search index (DBA B18 DX6)", () => {
  it("builds without problems and matches the committed apps/site/docs-index/ (node apps/site/docs-index.mjs)", () => {
    expect(built.problems).toEqual([]);
    expect(driftProblems(built.files)).toEqual([]);
  });

  it("publishes valid dba-docs/1 parts, each under 64 KiB", () => {
    expect(head).toMatchObject({ format: "dba-docs/1", site: "subetha", origin: "https://subetha.us" });
    expect(manifestProblems(head)).toEqual([]);
    for (const part of parts) expect(manifestProblems(part)).toEqual([]);
    for (const [name, content] of built.files) expect(Buffer.byteLength(content), name).toBeLessThan(64 * 1024);
  });

  it("has an entry for every operation, error code, price and MCP tool", () => {
    const spec = parseYaml(readFileSync(join(repo, "spec/openapi.yaml"), "utf8"), { merge: true });
    for (const item of Object.values(spec.paths) as Record<string, { operationId?: string }>[]) {
      for (const [method, op] of Object.entries(item)) {
        if (!["get", "put", "post", "delete", "patch", "head", "options"].includes(method)) continue;
        expect(ids.has(`subetha:op/${op.operationId}`), `${method} ${op.operationId}`).toBe(true);
      }
    }
    for (const code of Object.keys(JSON.parse(readFileSync(join(repo, "spec/errors.json"), "utf8")))) expect(ids.has(`subetha:error/${code}`), code).toBe(true);
    for (const sku of Object.keys(JSON.parse(readFileSync(join(repo, "pricing/generated/prices.json"), "utf8")).skus)) expect(ids.has(`subetha:price/${sku}`), sku).toBe(true);
    for (const tool of JSON.parse(readFileSync(join(repo, "spec/tools.json"), "utf8")).tools) expect(ids.has(`subetha:tool/${tool.name}`), tool.name).toBe(true);
    const publish = entries.find((e) => e.id === "subetha:op/publish");
    expect(publish).toMatchObject({ method: "POST", path: "/{topic}", billable: "subetha:price/publish" });
    expect(entries.find((e) => e.id === "subetha:error/insufficient_balance")).toMatchObject({ http_status: 402 });
    for (const e of entries.filter((e) => e.kind === "price")) expect(Number.isInteger(e.microdollars), e.id).toBe(true);
  });

  it("points every entry at a page that has its anchor", () => {
    const docsPages = new Set([...readFileSync(join(repo, "apps/site/docs-lib.mjs"), "utf8").matchAll(/\["([a-z0-9/-]+)", "/g)].map((m) => `/docs/${m[1]}.html`));
    for (const e of entries) {
      const [page, anchor] = e.url.split("#") as [string, string | undefined];
      if (e.kind === "guide") { expect(docsPages.has(page), e.id).toBe(true); continue; }
      const html = built.pages.get(page);
      expect(html, `${e.id} → ${page}`).toBeDefined();
      if (anchor) expect(html!.body, `${e.id} → #${anchor}`).toContain(`id="${anchor}"`);
    }
  });

  it("indexes entries exactly and guide sections, with the sibling origins for federated search", () => {
    const index = json("search-index.json");
    expect(index).toMatchObject({ format: "dba-docs-search/1", site: "subetha", siblings: ["https://devicebasedauth.org", "https://hashbin.org", "https://cronly.org"] });
    const records: { id: string; kind: string; exact?: string[] }[] = (index.shards ?? []).flatMap((p: string) => json(p.replace(/^\/docs\//, "")).records).concat(index.records ?? []);
    expect(records.find((r) => r.id === "subetha:op/askTopic")?.exact).toContain("POST /v1/ask");
    expect(records.find((r) => r.id === "subetha:error/insufficient_balance")?.exact).toContain("insufficient_balance");
    expect(records.some((r) => r.kind === "section" && r.id.startsWith("subetha:guide/publishing#"))).toBe(true);
    expect(records.filter((r) => r.kind === "concept").length).toBeGreaterThanOrEqual(10);
  });
});
