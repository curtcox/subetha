// `subetha export`: the account as JSON, or sealed on this device into a 256t export bundle.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { contentId, isContentId, newExportKey, openExport, parseExportBundle, sealExport } from "../src/export-bundle.ts";
import type { ExportFiles } from "../src/export-cli.ts";
// Fragment Kit's spec/vectors/export-bundle.json, unchanged.
import vectors from "./export-bundle-vectors.json" with { type: "json" };

const ACCOUNT = { version: 1, exported_at: "2027-01-01T00:00:00.000Z", account: { id: "acc_1", email: "private@example.com" } };
const KEY = "/config/export-key.json";

function device() {
  const disk = new Map<string, string>();
  const exportFiles: ExportFiles = { keyPath: KEY, read: async (p) => disk.get(p) ?? null, write: async (p, t) => void disk.set(p, t) };
  const run = async (...args: string[]) => {
    const out: string[] = [], err: string[] = [];
    const code = await main(["export", ...args], {
      out: (s) => out.push(s), err: (s) => err.push(s), exportFiles,
      env: { SUBETHA_TOKEN: "se_admin_test", SUBETHA_URL: "https://relay.test" },
      readConfig: async () => ({}), writeConfig: async () => {},
      fetch: (async (url: string | URL | Request) => String(url) === "https://relay.test/v1/export" ? Response.json(ACCOUNT) : Response.json({ error: "not_found" }, { status: 404 })) as typeof fetch,
    }, async () => "");
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { disk, run };
}

describe("the 256t export bundle format", () => {
  it("takes every valid vector, whose CIDs name their documents, and refuses every invalid one", async () => {
    for (const v of vectors.valid) {
      expect(parseExportBundle(JSON.stringify(v.manifest))).toEqual(v.manifest);
      for (const [i, d] of v.documents.entries()) expect(await contentId(d.bytes)).toBe(v.manifest.exports[i]!.cid);
    }
    for (const v of vectors.invalid) expect(() => parseExportBundle(JSON.stringify(v.manifest)), v.name).toThrow();
    expect(() => parseExportBundle(`${JSON.stringify(vectors.valid[0]!.manifest)}${" ".repeat(64 * 1024)}`)).toThrow(/too large/);
    expect(() => parseExportBundle("{")).toThrow(/not JSON/);
  });

  it("makes a CID that holds short content, and hashes the rest", async () => {
    expect(await contentId("")).toBe("AAAAAAAA");
    expect(await contentId("hello")).toBe("AAAAAAAFaGVsbG8");
    expect(isContentId(await contentId("hello"))).toBe(true);
    expect(isContentId(await contentId("x".repeat(65)))).toBe(true);
    for (const bad of ["AAAAAAAA", "AAAAAAAFaGVsbG9", "AAAAAAAFaGVsbG8A", "@export", 5]) expect(isContentId(bad), String(bad)).toBe(false);
  });

  it("checks the CID before it opens anything, and says when the key is another", async () => {
    const key = await newExportKey(), { sealed, entry } = await sealExport(key, "subetha", "application/json", "{}");
    expect(await openExport(key, sealed, entry.cid)).toBe("{}");
    await expect(openExport(key, `${sealed}A`, entry.cid)).rejects.toThrow(/not the one its CID names/);
    await expect(openExport(await newExportKey(), sealed, entry.cid)).rejects.toThrow(/can't be opened with this key/);
  });
});

describe("subetha export", () => {
  it("prints the standalone export, with no key and no files", async () => {
    const d = device();
    expect(await d.run()).toMatchObject({ code: 0, out: JSON.stringify(ACCOUNT, null, 2) });
    expect(d.disk.size).toBe(0);
  });

  it("seals the export and the list, adds another service's, and opens all of it again", async () => {
    const d = device();
    const first = await d.run("--bundle", "/backup/");
    expect(first).toMatchObject({ code: 0 });
    d.disk.set("/todospace.json", '{"format":"todospace-export"}\n');
    const second = await d.run("add", "/todospace.json", "--service", "todospace", "--bundle", "/backup");
    expect(second).toMatchObject({ code: 0 });
    expect(second.out).toBe(await contentId(d.disk.get("/backup/bundle.jwe")!));

    // Nothing in the folder can be read without the key, which is somewhere else.
    const folder = [...d.disk].filter(([p]) => p.startsWith("/backup/"));
    expect(folder).toHaveLength(3);
    for (const [, text] of folder) expect(text).toMatch(/^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(first.err).toContain(KEY);

    const manifest = parseExportBundle((await d.run("open", "/backup/bundle.jwe")).out);
    expect(manifest.exports.map((e) => [e.service, e.mediaType, e.access])).toEqual([["subetha", "application/json", "sealed"], ["todospace", "application/json", "sealed"]]);
    const [own, other] = manifest.exports.map((e) => `/backup/${e.cid}.jwe`);
    expect(JSON.parse((await d.run("open", own!)).out)).toEqual(ACCOUNT);
    expect((await d.run("open", other!)).out).toBe('{"format":"todospace-export"}');

    d.disk.set(own!, `${d.disk.get(own!)}A`);
    expect(await d.run("open", own!)).toMatchObject({ code: 2, err: expect.stringContaining("not the one its CID names") });
  });

  it("never makes a new key for a bundle sealed with another, or over a broken key file", async () => {
    const d = device();
    await d.run("--bundle", "/backup");
    const before = new Map(d.disk);
    d.disk.delete(KEY);
    expect(await d.run("--bundle", "/backup")).toMatchObject({ code: 2, err: expect.stringContaining("a key that isn't here") });
    expect(d.disk.has(KEY)).toBe(false);
    d.disk.set(KEY, "{}");
    expect(await d.run("--bundle", "/elsewhere")).toMatchObject({ code: 2, err: expect.stringContaining("not an export key file") });
    expect(d.disk.get("/backup/bundle.jwe")).toBe(before.get("/backup/bundle.jwe"));
  });

  it("writes nothing for a service name the format doesn't allow, and explains itself otherwise", async () => {
    const d = device();
    d.disk.set("/a.json", "{}");
    expect(await d.run("add", "/a.json", "--service", "Todo Space", "--bundle", "/backup")).toMatchObject({ code: 2, err: expect.stringContaining("lowercase name") });
    expect([...d.disk.keys()].some((p) => p.startsWith("/backup"))).toBe(false);
    for (const args of [["--bundle"], ["add", "/a.json"], ["open"], ["nonsense"]]) expect(await d.run(...args), args.join(" ")).toMatchObject({ code: 2, err: expect.stringContaining("usage:") });
    expect(await d.run("open", "/none.jwe")).toMatchObject({ code: 2 });
  });
});

describe("on a real disk", () => {
  const made: string[] = [];
  afterEach(() => { for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true }); });

  it("keeps the key and the sealed files to their owner, and refuses a file that isn't text", () => {
    const home = mkdtempSync(join(tmpdir(), "subetha-export-"));
    made.push(home);
    const run = (...args: string[]) => execFileSync(process.execPath, [join(import.meta.dirname, "../src/node-cli.ts"), "export", ...args], { env: { ...process.env, XDG_CONFIG_HOME: home }, encoding: "utf8", stdio: "pipe" });
    writeFileSync(join(home, "todo.json"), '{"a":"é"}\n');
    const cid = run("add", join(home, "todo.json"), "--service", "todospace", "--bundle", join(home, "backup")).trim();
    expect(isContentId(cid)).toBe(true);
    const files = [join(home, "subetha/export-key.json"), ...readdirSync(join(home, "backup")).map((f) => join(home, "backup", f))];
    expect(files).toHaveLength(3);
    if (process.platform !== "win32") for (const f of files) expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(run("open", files.find((f) => f.endsWith(".jwe") && !f.endsWith("bundle.jwe"))!)).toBe(readFileSync(join(home, "todo.json"), "utf8"));
    writeFileSync(join(home, "photo.zip"), new Uint8Array([0x50, 0x4b, 0xff, 0xfe]));
    expect(() => run("add", join(home, "photo.zip"), "--service", "photos", "--bundle", join(home, "backup"))).toThrow(/not UTF-8 text/);
  });
});
