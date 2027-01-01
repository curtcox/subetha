/** Token buckets in memory (a Durable Object's): `take` refuses with the seconds until one is free. */
export class Buckets {
  private readonly b = new Map<string, { tokens: number; at: number }>();
  take(key: string, perMs: number, burst: number, now = Date.now()): { ok: true } | { ok: false; retryAfterS: number } {
    const cur = this.b.get(key) ?? { tokens: burst, at: now };
    const tokens = Math.min(burst, cur.tokens + Math.max(0, now - cur.at) * perMs);
    if (tokens < 1) return { ok: false, retryAfterS: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
    this.b.set(key, { tokens: tokens - 1, at: now });
    // Forget idle keys now and then, so the map stays small.
    if (this.b.size > 5000) for (const [k, v] of this.b) if (now - v.at > 3_600_000) this.b.delete(k);
    return { ok: true };
  }
}
