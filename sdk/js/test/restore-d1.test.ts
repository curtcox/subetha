import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { loadBackupDir, parseRestoreArgs, verifyRestoreSql } from "../../../scripts/restore-d1.mjs";
import { restoreDrill } from "../../../scripts/restore-drill.mjs";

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

describe("scripts/restore-drill.mjs (^staging-restore-drill)", () => {
  /** wrangler, with a bucket in `dir` that holds one day and D1 databases in memory. */
  function cloudflare(dir: string, day: string, lose = "") {
    const dbs = new Map<string, DatabaseSync>(), asked: string[] = [];
    const run = (...a: string[]) => {
      asked.push(a.slice(0, 3).join(" "));
      const after = (flag: string) => a[a.indexOf(flag) + 1]!;
      if (a[0] === "r2") {
        if (!a[3]!.startsWith(`subetha-backups-staging/d1/${day}/`)) throw new Error("The specified key does not exist.");
        copyFileSync(join(dir, a[3]!.split("/").pop()!), after("--file"));
      } else if (a[1] === "create") dbs.set(a[2]!, new DatabaseSync(":memory:"));
      else if (a[1] === "delete") dbs.delete(a[2]!);
      else if (a.includes("--file")) { dbs.get(a[2]!)!.exec(readFileSync(after("--file"), "utf8")); if (lose) dbs.get(a[2]!)!.exec(lose); }
      else return JSON.stringify([{ results: dbs.get(a[2]!)!.prepare(after("--command")).all() }]);
      return "";
    };
    return { dbs, asked, run };
  }
  // More tables than one query may count.
  const tables = Array.from({ length: 60 }, (_, i) => ({ name: `t${i}`, sql: `CREATE TABLE t${i} (id INTEGER PRIMARY KEY)`, rows: Array.from({ length: i % 3 }, (_r, id) => ({ id })) }));
  const now = Date.UTC(2026, 11, 15, 1);

  it("restores yesterday's backup when there is none today, compares every table and deletes the database", () => {
    const dir = makeTmpDir();
    writeBackup(dir, tables);
    const cf = cloudflare(dir, "2026-12-14");
    expect(restoreDrill({ now, run: cf.run })).toEqual({ environment: "staging", day: "2026-12-14", tables: 60, rows: 60 });
    expect(cf.dbs.size).toBe(0);
    expect(cf.asked.filter((c) => c.startsWith("d1"))).toEqual(["create", "execute", "execute", "execute", "delete"].map((c) => `d1 ${c} subetha-staging-drill-${now}`));
  });

  it("fails when a table came back short, and still deletes the database; makes none without a backup", () => {
    const dir = makeTmpDir();
    writeBackup(dir, tables);
    const short = cloudflare(dir, "2026-12-14", "DELETE FROM t2 WHERE id = 1");
    expect(() => restoreDrill({ now, run: short.run })).toThrow(/t2: 1 of 2/);
    expect(short.dbs.size).toBe(0);
    const none = cloudflare(dir, "2026-12-01");
    expect(() => restoreDrill({ now, run: none.run })).toThrow(/does not exist/);
    expect(none.asked.some((c) => c.startsWith("d1"))).toBe(false);
  });
});
