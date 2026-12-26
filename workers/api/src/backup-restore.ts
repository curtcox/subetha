// Reading a backup.ts backup back: its manifest, and the SQL that recreates the database. Used by
// scripts/restore-d1.mjs under Node, so it depends on nothing of the Worker's.

export interface BackupManifest {
  version: 1;
  environment: string;
  created_at: number;
  day: string;
  tables: { name: string; sql: string; rows: number; file: string; bytes: number; sha256: string }[];
  /** CREATE INDEX / TRIGGER / VIEW statements, replayed after the tables. */
  extra_sql: string[];
}

export type BackupRow = Record<string, unknown>;

/** `name` as an SQL identifier. */
export const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

function sqlLiteral(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "object" && v !== null && "$b64" in v) {
    const bin = atob((v as { $b64: string }).$b64);
    return `X'${[...bin].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("")}'`;
  }
  return `'${String(v).replace(/'/g, "''")}'`;
}

/**
 * Statements that recreate the backup in an empty database: tables, rows (in batches of 100),
 * then indexes and triggers. `rows(table)` returns the decoded NDJSON lines of that table.
 * Run them in one transaction with foreign keys deferred (restore-d1.mjs writes a SQL file).
 */
export function restoreStatements(manifest: BackupManifest, rows: (table: string) => BackupRow[]): string[] {
  const out: string[] = [];
  for (const t of manifest.tables) out.push(t.sql);
  for (const t of manifest.tables) {
    const data = rows(t.name);
    if (data.length !== t.rows) throw new Error(`${t.name}: manifest says ${t.rows} rows, file has ${data.length}`);
    for (let i = 0; i < data.length; i += 100) {
      const batch = data.slice(i, i + 100);
      const cols = Object.keys(batch[0]!);
      out.push(`INSERT INTO ${quoteIdent(t.name)} (${cols.map(quoteIdent).join(", ")}) VALUES ` +
        batch.map((r) => `(${cols.map((c) => sqlLiteral(r[c])).join(", ")})`).join(", "));
    }
  }
  out.push(...manifest.extra_sql);
  return out;
}

/** The statements as one SQL file for `wrangler d1 execute --file`. */
export function restoreSql(manifest: BackupManifest, rows: (table: string) => BackupRow[]): string {
  return ["PRAGMA defer_foreign_keys = ON;", ...restoreStatements(manifest, rows).map((s) => `${s};`)].join("\n") + "\n";
}
