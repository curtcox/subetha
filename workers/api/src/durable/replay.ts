// Replay protection for signed requests: each signature (or DPoP proof id) is accepted once.
//
// Live keys are kept in memory and in `nonce_chunks`, a row per CHUNK of them. A claim rewrites the
// row in use without its expired keys, so it writes one row and nothing is ever deleted; a key per
// row cost three (the row, its index and its deletion). The row is written before the claim is
// answered, so a restart can't let a replay through.

const CHUNK = 64;

interface Chunk { id: number; keys: Map<string, number>; exp: number }

export class ReplayGuard {
  private chunks: Chunk[] | null = null;
  private current: Chunk | null = null;
  private readonly storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) { this.storage = storage; }

  /** False when `key` was claimed before and that claim hasn't expired. Synchronous, so atomic. */
  claim(key: string, ttlMs: number, now = Date.now()): boolean {
    const chunks = (this.chunks ??= this.load(now));
    if (chunks.some((c) => (c.keys.get(key) ?? 0) >= now)) return false;
    const c = this.writable(chunks, now);
    c.keys.set(key, now + ttlMs);
    c.exp = Math.max(c.exp, now + ttlMs);
    try {
      this.save(c);
    } catch (e) {
      this.chunks = this.current = null; // Read again what is really stored.
      throw e;
    }
    return true;
  }

  /** The chunk in use while it has room, then one whose keys have all expired, then a new one. */
  private writable(chunks: Chunk[], now: number): Chunk {
    const cur = this.current;
    if (cur) {
      for (const [k, exp] of cur.keys) if (exp < now) cur.keys.delete(k);
      if (cur.keys.size < CHUNK) return cur;
    }
    let next = chunks.find((c) => c.exp < now);
    if (next) next.keys.clear();
    else chunks.push(next = { id: chunks.reduce((m, c) => Math.max(m, c.id), 0) + 1, keys: new Map(), exp: 0 });
    return (this.current = next);
  }

  private save(c: Chunk) {
    this.storage.sql.exec("INSERT INTO nonce_chunks (id, exp, keys) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET exp = excluded.exp, keys = excluded.keys", c.id, c.exp, JSON.stringify([...c.keys]));
  }

  private load(now: number): Chunk[] {
    const sql = this.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS nonce_chunks (id INTEGER PRIMARY KEY, exp INTEGER NOT NULL, keys TEXT NOT NULL)");
    const chunks = sql.exec<{ id: number; exp: number; keys: string }>("SELECT id, exp, keys FROM nonce_chunks ORDER BY id").toArray()
      .map((r): Chunk => ({ id: r.id, exp: r.exp, keys: new Map(r.exp < now ? [] : JSON.parse(r.keys) as [string, number][]) }));
    // Until 2026-12-16 each key had a row of its own; keep refusing the ones still live.
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'nonces'").toArray().length) {
      this.storage.transactionSync(() => {
        const old = sql.exec<{ k: string; exp: number }>("SELECT k, exp FROM nonces WHERE exp >= ?", now).toArray();
        for (let i = 0; i < old.length; i += CHUNK) {
          const part = old.slice(i, i + CHUNK);
          const c: Chunk = { id: chunks.reduce((m, x) => Math.max(m, x.id), 0) + 1, keys: new Map(part.map((r) => [r.k, r.exp])), exp: Math.max(...part.map((r) => r.exp)) };
          this.save(c);
          chunks.push(c);
        }
        sql.exec("DROP TABLE nonces");
      });
    }
    this.current = chunks.find((c) => c.exp >= now && c.keys.size < CHUNK) ?? null;
    return chunks;
  }
}
