/** Tides for any harbor: a plain half-day wave, shifted by the harbor's name. For show, not for boats. */
export function harborTide(name: string, now = Date.now()): string {
  const harbor = name.trim().replace(/[^\p{L}\p{N} '-]/gu, "").slice(0, 40) || "the harbor", period = 12.42 * 3600_000;
  const shift = [...harbor.toLowerCase()].reduce((n, c) => (n * 31 + c.codePointAt(0)!) % 9973, 7) / 9973;
  const high = (Math.ceil(now / period - shift) + shift) * period, low = high - period / 2 > now ? high - period / 2 : high + period / 2;
  const range = 0.6 + shift * 1.8, clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const rows = [[high, `⬆️ High water ${clock(high)}, ${(range + 0.3).toFixed(1)} m`], [low, `⬇️ Low water ${clock(low)}, 0.3 m`]] as [number, string][];
  return [`**${harbor}**`, ...rows.sort((a, b) => a[0] - b[0]).map(([, s]) => `- ${s}`), "_Made-up numbers: this is a demo, not a tide table._"].join("\n");
}
