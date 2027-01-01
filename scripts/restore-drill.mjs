#!/usr/bin/env node
// The quarterly restore drill (infra/README.md): takes staging's newest nightly backup, checks it,
// restores it into a new D1 database, compares every table's row count with the backup's manifest,
// and deletes that database again. Nothing else is written, and only table names and counts are printed.
//
//   node --experimental-strip-types scripts/restore-drill.mjs
//
// Needs Cloudflare credentials that can edit D1 and read R2. The workflow "Restore drill" has them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMain } from "./lib/cli.mjs";
import { downloadBackupFromR2, loadBackupDir, verifyRestoreSql, wrangler } from "./restore-d1.mjs";
import { quoteIdent } from "../workers/api/src/backup-restore.ts";

const BUCKET = "subetha-backups-staging";
const DAY_MS = 86_400_000;
/** D1 answers at most 100 columns a row. */
const COUNTS_PER_QUERY = 50;

/** @typedef {(...args: string[]) => string} Run */

/** Today's backup, or yesterday's before tonight's has run. @param {string} dir @param {number} now @param {Run} run */
function newestBackup(dir, now, run) {
  const [today, yesterday] = [now, now - DAY_MS].map((t) => new Date(t).toISOString().slice(0, 10));
  for (const day of [/** @type {string} */ (today), /** @type {string} */ (yesterday)]) {
    try { downloadBackupFromR2(BUCKET, day, join(dir, day), run); } catch (e) {
      if (day === yesterday) throw e;
      console.error(`no backup of ${day} yet: trying the day before`);
      continue;
    }
    return loadBackupDir(join(dir, day));
  }
  throw new Error("no backup");
}

/** How many rows each table of a remote database holds. @param {string} db @param {string[]} tables @param {Run} run */
function remoteCounts(db, tables, run) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (let i = 0; i < tables.length; i += COUNTS_PER_QUERY) {
    const query = `SELECT ${tables.slice(i, i + COUNTS_PER_QUERY).map((t) => `(SELECT COUNT(*) FROM ${quoteIdent(t)}) AS ${quoteIdent(t)}`).join(", ")}`;
    Object.assign(counts, JSON.parse(run("d1", "execute", db, "--remote", "--json", "--command", query))[0].results[0]);
  }
  return counts;
}

/** @param {{ now?: number, run?: Run }} [o] */
export function restoreDrill({ now = Date.now(), run = wrangler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "subetha-drill-"));
  const db = `subetha-staging-drill-${now}`;
  let made = false;
  try {
    const { manifest, sql, totalRows } = newestBackup(dir, now, run);
    verifyRestoreSql(manifest, sql);
    const file = join(dir, "restore.sql");
    writeFileSync(file, sql);
    run("d1", "create", db);
    made = true;
    run("d1", "execute", db, "--remote", "--yes", "--file", file);
    const counts = remoteCounts(db, manifest.tables.map((t) => t.name), run);
    const wrong = manifest.tables.filter((t) => counts[t.name] !== t.rows).map((t) => `${t.name}: ${counts[t.name]} of ${t.rows}`);
    if (wrong.length) throw new Error(`restored row counts differ from the manifest: ${wrong.join("; ")}`);
    return { environment: manifest.environment, day: manifest.day, tables: manifest.tables.length, rows: totalRows };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (made) run("d1", "delete", db, "--skip-confirmation");
  }
}

if (isMain(import.meta.url)) {
  const started = Date.now(), r = restoreDrill();
  console.log(`Restored ${r.environment}'s backup of ${r.day} into a new D1 database: ${r.tables} tables and ${r.rows} rows, every count as in its manifest. ${Math.round((Date.now() - started) / 1000)} s. The database is deleted.`);
}
