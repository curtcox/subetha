import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error ESM script without .d.ts
import { loadBackupDir, parseRestoreArgs, verifyRestoreSql } from "../../../scripts/restore-d1.mjs";

const dirs: string[] = [];
function makeTmpDir() {
  const d = mkdtempSync(join(tmpdir(), "subetha-restore-d1-"));
  dirs.push(d);
  return d;
}

function writeBackup(
  dir: string,
  tables: { name: string; sql: string; rows: Record<string, unknown>[] }[],
  extraSql: string[] = [],
  opts: { version?: number; overrideSha?: Record<string, string>; overrideRows?: Record<string, number> } = {},
) {
  const manifestTables = tables.map((t) => {
    const ndjson = t.rows.length ? t.rows.map((r) => JSON.stringify(r)).join("\n") + "\n" : "";
    const gz = gzipSync(Buffer.from(ndjson, "utf8"));
    const file = `${t.name}.ndjson.gz`;
    writeFileSync(join(dir, file), gz);
    const sha256 = opts.overrideSha?.[t.name] ?? createHash("sha256").update(gz).digest("hex");
    return {
      name: t.name,
      sql: t.sql,
      rows: opts.overrideRows?.[t.name] ?? t.rows.length,
      file,
      bytes: gz.length,
      sha256,
    };
  });
  const manifest = {
    version: opts.version ?? 1,
    environment: "staging",
    created_at: Date.UTC(2026, 11, 14, 3, 17),
    day: "2026-12-14",
    tables: manifestTables,
    extra_sql: extraSql,
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("scripts/restore-d1.mjs (^restore-drill-prep)", () => {
  it("loads a backup dir, verifies SHA-256 + SQLite integrity/FK/counts/blobs/ledger, and runs via CLI", () => {
    const dir = makeTmpDir();
    const outPath = join(dir, "restore.sql");
    writeBackup(
      dir,
      [
        {
          name: "accounts",
          sql: 'CREATE TABLE "accounts" (id TEXT PRIMARY KEY, handle TEXT NOT NULL, meta BLOB)',
          rows: [
            { id: "acc_1", handle: "alice", meta: { $b64: Buffer.from("hello\x00world").toString("base64") } },
            { id: "acc_2", handle: "o'brien", meta: null },
          ],
        },
        {
          name: "ledger_journal",
          sql: 'CREATE TABLE "ledger_journal" (id INTEGER PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), available_after INTEGER NOT NULL, reserved_after INTEGER NOT NULL)',
          rows: [
            { id: 1, account_id: "acc_1", available_after: 5000000, reserved_after: 0 },
            { id: 2, account_id: "acc_1", available_after: 4999900, reserved_after: 100 },
            { id: 3, account_id: "acc_2", available_after: 1000000, reserved_after: 0 },
          ],
        },
      ],
      ['CREATE INDEX idx_ledger_account ON "ledger_journal" (account_id)'],
    );

    expect(parseRestoreArgs(["--dir", dir, "--verify", "--json", "--out", outPath])).toMatchObject({
      dir,
      verify: true,
      json: true,
      out: outPath,
    });

    const loaded = loadBackupDir(dir);
    expect(loaded.totalRows).toBe(5);
    const verified = verifyRestoreSql(loaded.manifest, loaded.sql);
    expect(verified).toEqual({
      ok: true,
      environment: "staging",
      day: "2026-12-14",
      tables: 2,
      totalRows: 5,
      tableCounts: { accounts: 2, ledger_journal: 3 },
      ledgerAccounts: 2,
    });

    // End-to-end CLI invocation with --verify --json --out.
    const stdout = execFileSync(
      process.execPath,
      ["--experimental-strip-types", "scripts/restore-d1.mjs", "--dir", dir, "--verify", "--json", "--out", outPath],
      { cwd: resolve(fileURLToPath(import.meta.url), "../../../.."), encoding: "utf8" },
    );
    const summary = JSON.parse(stdout) as { totalRows: number; verification: { ok: boolean; ledgerAccounts: number } };
    expect(summary.totalRows).toBe(5);
    expect(summary.verification.ok).toBe(true);
    expect(summary.verification.ledgerAccounts).toBe(2);
    expect(readFileSync(outPath, "utf8")).toContain("PRAGMA defer_foreign_keys = ON;");
  });

  it("rejects corrupted SHA-256, unsupported manifest versions, row-count mismatches, and broken foreign keys", () => {
    // Corrupted SHA-256
    const badShaDir = makeTmpDir();
    writeBackup(
      badShaDir,
      [{ name: "accounts", sql: 'CREATE TABLE "accounts" (id TEXT PRIMARY KEY)', rows: [{ id: "acc_1" }] }],
      [],
      { overrideSha: { accounts: "0".repeat(64) } },
    );
    expect(() => loadBackupDir(badShaDir)).toThrow(/SHA-256 mismatch/);

    // Unsupported version
    const badVerDir = makeTmpDir();
    writeBackup(badVerDir, [], [], { version: 2 });
    expect(() => loadBackupDir(badVerDir)).toThrow(/unsupported backup version 2/);

    // Row count mismatch
    const badRowsDir = makeTmpDir();
    writeBackup(
      badRowsDir,
      [{ name: "accounts", sql: 'CREATE TABLE "accounts" (id TEXT PRIMARY KEY)', rows: [{ id: "acc_1" }] }],
      [],
      { overrideRows: { accounts: 99 } },
    );
    expect(() => loadBackupDir(badRowsDir)).toThrow(/manifest says 99 rows, file has 1/);

    // Child table listed before parent table succeeds thanks to PRAGMA defer_foreign_keys = ON.
    const reverseFkDir = makeTmpDir();
    writeBackup(reverseFkDir, [
      {
        name: "child_tokens",
        sql: 'CREATE TABLE "child_tokens" (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES parent_accounts(id))',
        rows: [{ id: "tok_1", account_id: "acc_1" }],
      },
      {
        name: "parent_accounts",
        sql: 'CREATE TABLE "parent_accounts" (id TEXT PRIMARY KEY)',
        rows: [{ id: "acc_1" }],
      },
    ]);
    const revLoaded = loadBackupDir(reverseFkDir);
    expect(verifyRestoreSql(revLoaded.manifest, revLoaded.sql).ok).toBe(true);

    // Broken foreign key caught by verifyRestoreSql at COMMIT / foreign_key_check.
    const badFkDir = makeTmpDir();
    writeBackup(badFkDir, [
      { name: "accounts", sql: 'CREATE TABLE "accounts" (id TEXT PRIMARY KEY)', rows: [] },
      {
        name: "tokens",
        sql: 'CREATE TABLE "tokens" (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id))',
        rows: [{ id: "tok_1", account_id: "acc_missing" }],
      },
    ]);
    const loaded = loadBackupDir(badFkDir);
    expect(() => verifyRestoreSql(loaded.manifest, loaded.sql)).toThrow(/FOREIGN KEY constraint failed|foreign_key_check failed/);
  });
});
