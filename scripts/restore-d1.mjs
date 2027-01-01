#!/usr/bin/env node
// Turns a nightly D1 backup (workers/api/src/backup.ts) into SQL for `wrangler d1 execute`,
// and optionally verifies it by loading the SQL into a fresh in-memory SQLite database.
//
//   node --experimental-strip-types scripts/restore-d1.mjs --bucket subetha-backups-production --day 2026-11-22 --verify --out restore.sql
//   node --experimental-strip-types scripts/restore-d1.mjs --dir ./backup-2026-11-22 --verify --out restore.sql
//
// --bucket downloads d1/<day>/* with wrangler (needs Cloudflare credentials) into --dir (default
// ./d1-backup-<day>). Every file's SHA-256 is checked against the manifest before any SQL is
// written. Restore into an EMPTY database (a new D1, or after dropping every table):
//   wrangler d1 execute <db> --remote --file restore.sql
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { isMain } from "./lib/cli.mjs";
import { quoteIdent, restoreSql } from "../workers/api/src/backup-restore.ts";

/**
 * @typedef {import("../workers/api/src/backup-restore.ts").BackupManifest} BackupManifest
 * @typedef {import("../workers/api/src/backup-restore.ts").BackupRow} BackupRow
 */

/** @param {string[]} argv */
export function parseRestoreArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      bucket: { type: "string" },
      day: { type: "string" },
      dir: { type: "string" },
      out: { type: "string" },
      verify: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });
  return values;
}

/** Reads a downloaded backup directory, verifies every file's SHA-256, and generates restore SQL. @param {string} dir */
export function loadBackupDir(dir) {
  /** @type {BackupManifest} */
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  if (manifest.version !== 1) throw new Error(`unsupported backup version ${manifest.version}`);
  if (!Array.isArray(manifest.tables)) throw new Error("manifest.tables must be an array");
  /** @type {Record<string, BackupRow[]>} */
  const rows = {};
  for (const t of manifest.tables) {
    const body = readFileSync(join(dir, t.file));
    const sha = createHash("sha256").update(body).digest("hex");
    if (sha !== t.sha256) throw new Error(`${t.file}: SHA-256 mismatch (backup corrupt or incomplete)`);
    rows[t.name] = gunzipSync(body).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  const sql = restoreSql(manifest, (t) => rows[t] ?? []);
  const totalRows = manifest.tables.reduce((n, t) => n + t.rows, 0);
  return { manifest, rows, sql, totalRows };
}

/**
 * Replays `sql` into a fresh in-memory SQLite database and verifies:
 * - PRAGMA integrity_check === "ok"
 * - PRAGMA foreign_key_check has 0 violations
 * - Every table's restored row count matches manifest.json
 * - If ledger_journal exists, reports how many distinct accounts can be rehydrated from it
 * @param {BackupManifest} manifest
 * @param {string} sql
 */
export function verifyRestoreSql(manifest, sql) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("BEGIN;");
    db.exec(sql);
    db.exec("COMMIT;");

    const integrity = db.prepare("PRAGMA integrity_check;").all();
    const integrityOk = integrity.length === 1 && integrity[0]?.integrity_check === "ok";
    if (!integrityOk) {
      throw new Error(`SQLite integrity_check failed: ${JSON.stringify(integrity)}`);
    }

    const fkErrors = db.prepare("PRAGMA foreign_key_check;").all();
    if (fkErrors.length > 0) {
      throw new Error(`SQLite foreign_key_check failed (${fkErrors.length} violations): ${JSON.stringify(fkErrors.slice(0, 5))}`);
    }

    /** @type {Record<string, number>} */
    const tableCounts = {};
    for (const t of manifest.tables) {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t.name)}`).get();
      const count = Number(row?.n ?? 0);
      if (count !== t.rows) {
        throw new Error(`restored table ${t.name} has ${count} rows, expected ${t.rows}`);
      }
      tableCounts[t.name] = count;
    }

    let ledgerAccounts = null;
    if (manifest.tables.some((t) => t.name === "ledger_journal")) {
      const row = db.prepare("SELECT COUNT(DISTINCT account_id) AS n FROM \"ledger_journal\"").get();
      ledgerAccounts = Number(row?.n ?? 0);
    }

    return {
      ok: true,
      environment: manifest.environment,
      day: manifest.day,
      tables: manifest.tables.length,
      totalRows: manifest.tables.reduce((n, t) => n + t.rows, 0),
      tableCounts,
      ...(ledgerAccounts !== null ? { ledgerAccounts } : {}),
    };
  } finally {
    db.close();
  }
}

/** Runs wrangler in workers/api and returns what it printed. @param {string[]} a */
export const wrangler = (...a) =>
  execFileSync("pnpm", ["--silent", "--filter", "@subetha/api", "exec", "wrangler", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });

/** @param {string} bucket @param {string} day @param {string} dir @param {(...a: string[]) => string} [run] */
export function downloadBackupFromR2(bucket, day, dir, run = wrangler) {
  mkdirSync(dir, { recursive: true });
  /** @param {string} name */
  const get = (name) =>
    run("r2", "object", "get", `${bucket}/d1/${day}/${name}`, "--remote", "--file", resolve(dir, name));
  get("manifest.json");
  for (const t of JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).tables) get(t.file);
}

if (isMain(import.meta.url)) {
  const args = parseRestoreArgs(process.argv.slice(2));
  if (args.bucket ? !args.day : !args.dir) {
    console.error("usage: restore-d1.mjs (--dir <downloaded backup> | --bucket <r2 bucket> --day YYYY-MM-DD) [--verify] [--json] [--out restore.sql]");
    process.exit(2);
  }
  const dir = args.dir ?? `d1-backup-${args.day}`;
  if (args.bucket && args.day) downloadBackupFromR2(args.bucket, args.day, dir);

  const { manifest, sql, totalRows } = loadBackupDir(dir);
  const verification = args.verify ? verifyRestoreSql(manifest, sql) : null;

  if (args.out) writeFileSync(args.out, sql);
  else if (!args.json) process.stdout.write(sql);

  if (args.json) {
    process.stdout.write(JSON.stringify({
      environment: manifest.environment,
      day: manifest.day,
      tables: manifest.tables.length,
      totalRows,
      ...(args.out ? { out: args.out } : {}),
      ...(verification ? { verification } : {}),
    }, null, 2) + "\n");
  } else {
    const suffix = verification ? ` [verified OK in SQLite${verification.ledgerAccounts !== undefined ? `, ${verification.ledgerAccounts} ledger accounts` : ""}]` : "";
    console.error(`${manifest.environment} backup of ${manifest.day}: ${manifest.tables.length} tables, ${totalRows} rows${args.out ? ` → ${args.out}` : ""}${suffix}`);
  }
}
