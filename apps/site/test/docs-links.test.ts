// Docs second pass (devicebasedauth.org ^sibling-docs-second): ID links into this site's and the
// other sites' manifests, llms-docs.txt, and search under a base path (the GitHub Pages copy).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDocsIndex, linkIds, llmsDocsText, SITE_MANIFESTS_DIR } from "../docs-index.mjs";
// @ts-expect-error plain browser JS module without types
import { basedFetcher } from "../public/docs-base.js";

const repo = join(import.meta.dirname, "../../..");
const built = buildDocsIndex();

describe("ID links", () => {
  it("keeps the other three sites' manifests and resolves their ids to absolute URLs", () => {
    const sites = new Set(readdirSync(SITE_MANIFESTS_DIR).map((name) => name.replace(/-\d+\.json$/, "")));
    expect([...sites].sort()).toEqual(["cronly", "dba", "hashbin"]);
    expect(built.resolveUrl("dba:concept/sign-in")).toBe("https://devicebasedauth.org/docs/concepts/sign-in.html");
    expect(built.resolveUrl("cronly:concept/job")).toBe("https://cronly.org/docs/concepts/job.html");
    expect(built.resolveUrl("subetha:op/publish")).toBe("/docs/api/operations.html#publish");
    expect(built.resolveUrl("dba:concept/no-such-thing")).toBeNull();
  });

  it("rewrites ID links in guides and leaves unknown ones for the build to refuse", () => {
    expect(linkIds("[Sign in](dba:concept/sign-in) and [x](hashbin:concept/nope)", built.resolveUrl))
      .toBe("[Sign in](https://devicebasedauth.org/docs/concepts/sign-in.html) and [x](hashbin:concept/nope)");
    expect(built.problems).toEqual([]);
  });

  it("uses real cross-site links where the guides mention DBA, hashbin and cronly", () => {
    const md = readdirSync(join(repo, "docs")).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(repo, "docs", f), "utf8")).join("\n");
    for (const site of ["dba", "hashbin", "cronly"]) expect(md, site).toMatch(new RegExp(`\\]\\(${site}:[a-z]+/`));
  });

  it("docs/api.md links into the generated reference instead of repeating a route table", () => {
    const api = readFileSync(join(repo, "docs/api.md"), "utf8");
    expect(api).not.toMatch(/^\| Area \| Routes \|/m);
    expect(api).toContain("(subetha:op/publish)");
  });
});

describe("llms-docs.txt", () => {
  it("has every concept in full and an index of every entry", () => {
    const text = llmsDocsText(built.entries);
    expect(text.startsWith("# subetha.us docs for agents")).toBe(true);
    for (const e of built.entries.filter((e) => e.kind === "concept")) expect(text).toContain(`### ${e.title} (${e.id})`);
    expect(text).toContain("- subetha:op/publish: POST /{topic} https://subetha.us/docs/api/operations.html#publish");
    expect(text).toContain("- subetha:tool/docs_search:");
  });
});

describe("search under a base path", () => {
  it("reads this site's index under the base and makes record URLs absolute under it", async () => {
    const asked: string[] = [];
    const fake = async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ records: [{ id: "a", url: "/docs/api/operations.html#publish" }, { id: "b", url: "https://hashbin.org/docs/" }] }));
    };
    const fetcher = basedFetcher("/subetha/", "https://curtcox.github.io", fake);
    const body = await (await fetcher("/docs/search-index-1.json", {})).json();
    expect(asked).toEqual(["https://curtcox.github.io/subetha/docs/search-index-1.json"]);
    expect(body.records.map((r: { url: string }) => r.url)).toEqual(["https://curtcox.github.io/subetha/docs/api/operations.html#publish", "https://hashbin.org/docs/"]);
    await fetcher("https://cronly.org/docs/search-index.json", {});
    expect(asked.at(-1)).toBe("https://cronly.org/docs/search-index.json");
  });
});

describe("runnable examples (docs/examples/)", () => {
  const example = built.entries.find((e) => e.id === "subetha:example/whoami-and-topic");

  it("publishes each example as an entry, a page, a bundle and search records", () => {
    expect(example).toMatchObject({ kind: "example", url: "/docs/examples/whoami-and-topic.html", links: { uses: ["subetha:op/whoami", "subetha:op/putTopic"] } });
    const page = built.pages.get("/docs/examples/whoami-and-topic.html")!;
    expect(page.body).toContain('data-bundle="/docs/examples/whoami-and-topic.json"');
    expect(page.body).toContain("What you should see");
    expect(built.pages.get("/docs/examples/index.html")?.body).toContain("/docs/examples/whoami-and-topic.html");
    const bundle = JSON.parse(built.files.get("examples/whoami-and-topic.json")!);
    expect(bundle).toMatchObject({ format: "dba-docs-example/1", id: "subetha:example/whoami-and-topic", cost: 1000 });
    expect(bundle.steps.map((s: { file: string }) => s.file)).toEqual(["01-whoami.http", "02-topic.http", "03-summary.js"]);
    const index = JSON.parse(built.files.get("search-index.json")!);
    const records = (index.shards ?? []).flatMap((p: string) => JSON.parse(built.files.get(p.replace(/^\/docs\//, ""))!).records);
    expect(records.some((r: { id: string }) => r.id === "subetha:example/whoami-and-topic")).toBe(true);
    expect(built.entries.find((e) => e.id === "subetha:op/whoami")?.links.used_by).toContain("subetha:example/whoami-and-topic");
  });

  it("puts the example and its steps in llms-docs.txt", () => {
    const text = llmsDocsText(built.entries);
    expect(text).toContain("### Who am I on subetha, then create a topic (subetha:example/whoami-and-topic)");
    expect(text).toContain("Step 2: topic (http)");
  });
});
