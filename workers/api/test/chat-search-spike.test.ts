// CHAT_PLAN C8: per-workspace keyword search uses SQLite FTS5 inside a Durable Object. This pins
// that the Durable Object SQLite build in workerd ships FTS5 with the features the index needs.
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/types.ts";

const e = env as unknown as Env;

describe("FTS5 in Durable Object SQLite (chat search spike)", () => {
  it("creates an FTS5 index, ranks with bm25, and supports prefix and phrase queries", async () => {
    const stub = e.TOPIC.get(e.TOPIC.idFromName("@fts-spike/c_general"));
    const rows = await runInDurableObject(stub, async (_obj, state) => {
      const sql = state.storage.sql;
      sql.exec("CREATE VIRTUAL TABLE IF NOT EXISTS spike_fts USING fts5(body, channel UNINDEXED, id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')");
      const docs: [string, string, string][] = [
        ["Deployed the relay to staging :rocket:", "c_ops", "01A"],
        ["Café menu is up, see #general", "c_general", "01B"],
        ["deploy failed again, rolling back the deployment", "c_ops", "01C"],
        ["lunch?", "c_random", "01D"],
      ];
      for (const [body, channel, id] of docs) sql.exec("INSERT INTO spike_fts (body, channel, id) VALUES (?, ?, ?)", body, channel, id);
      const q = (match: string) => sql.exec<{ id: string }>("SELECT id FROM spike_fts WHERE spike_fts MATCH ? ORDER BY bm25(spike_fts), id", match).toArray().map((r) => r.id);
      const snippet = sql.exec<{ s: string }>("SELECT snippet(spike_fts, 0, '[', ']', '…', 4) AS s FROM spike_fts WHERE spike_fts MATCH 'staging'").one().s;
      const out = { prefix: q("deploy*"), phrase: q('"rolling back"'), diacritics: q("cafe"), and: q("deploy* AND relay"), snippet };
      sql.exec("DELETE FROM spike_fts WHERE id = ?", "01C");
      return { ...out, afterDelete: q("deploy*") };
    });
    expect(new Set(rows.prefix)).toEqual(new Set(["01A", "01C"]));
    expect(rows.phrase).toEqual(["01C"]);
    expect(rows.diacritics).toEqual(["01B"]);
    expect(rows.and).toEqual(["01A"]);
    expect(rows.snippet).toContain("[staging]");
    expect(rows.afterDelete).toEqual(["01A"]);
  });
});
