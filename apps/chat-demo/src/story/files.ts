// The files in the sample conversations. They're drawn here, so the page needs no assets of its own.

interface Drawn { type: string; width?: number; height?: number; duration?: number; draw: () => string | Uint8Array }

const INK = "#191919", MUTED = "#666666", GRID = "#e7e7e7", AXIS = "#c2c2c2", BLUE = "#257de0";
const svg = (width: number, height: number, body: string, label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${label}" font-family="ui-sans-serif, system-ui, sans-serif">${body}</svg>`;
const text = (x: number, y: number, s: string, o: { size?: number; fill?: string; anchor?: string; weight?: number } = {}) =>
  `<text x="${x}" y="${y}" font-size="${o.size ?? 13}" fill="${o.fill ?? MUTED}" text-anchor="${o.anchor ?? "start"}" font-weight="${o.weight ?? 400}">${s}</text>`;
const heading = (title: string, sub: string) => `<rect width="100%" height="100%" fill="#ffffff"/>${text(24, 34, title, { size: 17, fill: INK, weight: 600 })}${text(24, 54, sub)}`;
/** A bar with its far end rounded, standing on a baseline. */
const column = (x: number, y: number, w: number, h: number) => (h < 1 ? "" : `<path d="M${x} ${y + h}V${y + Math.min(4, h)}q0-4 4-4h${w - 8}q4 0 4 4V${y + h}z" fill="${BLUE}"/>`);

/** Failed tide lookups, ten minutes a bar. */
function tideErrors(): string {
  const counts = [0, 1, 0, 38, 212, 240, 231, 118, 9, 0, 1, 0], left = 56, base = 250, height = 170, step = 46;
  const y = (n: number) => base - (n / 250) * height;
  return svg(640, 300, heading("Tide lookups failing, per 10 minutes", "13:30 to 15:30 · sample data")
    + [0, 125, 250].map((n) => `<line x1="${left}" x2="612" y1="${y(n)}" y2="${y(n)}" stroke="${n ? GRID : AXIS}"/>${text(left - 8, y(n) + 4, String(n), { size: 12, anchor: "end" })}`).join("")
    + counts.map((n, i) => column(left + 8 + i * step, y(n), 24, base - y(n))).join("")
    + ["13:30", "14:00", "14:30", "15:00"].map((t, i) => text(left + 20 + i * 3 * step, base + 20, t, { size: 12, anchor: "middle" })).join("")
    + text(left + 20 + 5 * step, y(240) - 8, "240", { size: 12, fill: INK, anchor: "middle" })
    + `<line x1="${left + 7.5 * step + 3}" x2="${left + 7.5 * step + 3}" y1="84" y2="${base}" stroke="${MUTED}" stroke-dasharray="3 3"/>${text(left + 7.5 * step + 10, 96, "fallback deployed, 14:46", { size: 12, fill: INK })}`,
  "Bar chart: failed tide lookups rise to 240 per ten minutes around 14:20 and fall to almost none after the fallback is deployed at 14:46");
}

/** How long a cancelled berth stays empty. */
function berthFill(): string {
  const rows: [string, number, string][] = [["2.3 (phone calls)", 19, "19 h"], ["2.4 beta (automatic offers)", 3, "3 h"]];
  return svg(640, 200, heading("Time to refill a cancelled berth", "Median hours, 4 beta marinas, 61 cancellations · sample data")
    + rows.map(([name, hours, label], i) => {
      const y = 86 + i * 52, w = (hours / 19) * 330;
      return `${text(206, y + 15, name, { anchor: "end", fill: INK })}<path d="M216 ${y}h${w - 4}q4 0 4 4v14q0 4-4 4h-${w - 4}z" fill="${BLUE}"/>${text(224 + w, y + 15, label, { fill: INK, weight: 600 })}`;
    }).join("") + `<line x1="216" x2="216" y1="78" y2="168" stroke="${AXIS}"/>`,
  "Bar chart: a cancelled berth is refilled in 19 hours with version 2.3 and 3 hours with the 2.4 beta");
}

/** The offer a skipper gets on their phone. */
function offerScreen(): string {
  const button = (y: number, label: string, fill: string, ink: string) => `<rect x="44" y="${y}" width="232" height="44" rx="10" fill="${fill}"/>${text(160, y + 28, label, { size: 15, fill: ink, anchor: "middle", weight: 600 })}`;
  return svg(320, 560, `<rect width="320" height="560" rx="34" fill="#10243a"/><rect x="12" y="12" width="296" height="536" rx="26" fill="#f4f8fb"/>`
    + text(36, 58, "Moorings", { size: 15, fill: "#10243a", weight: 700 }) + text(284, 58, "9:41", { anchor: "end" })
    + `<rect x="28" y="80" width="264" height="150" rx="16" fill="#cfe6f5"/><path d="M28 190q33-16 66 0t66 0 66 0 66 0v24q0 16-16 16H44q-16 0-16-16z" fill="#3f8fc4"/><path d="M160 104v70h-44zM168 116v58h34z" fill="#ffffff"/><path d="M108 180h104l-14 20h-76z" fill="#d9573f"/>`
    + text(36, 268, "A berth is free", { size: 22, fill: INK, weight: 700 })
    + text(36, 296, "Pontoon C, berth 14", { size: 15, fill: INK }) + text(36, 318, "Fri to Sun · 2 nights · 11 m · 2.4 m deep")
    + text(36, 352, "Held for you for 30 minutes.", { fill: INK }) + text(36, 372, "Then it's offered to the next boat.")
    + button(404, "Take this berth", "#1d6fa8", "#ffffff") + button(460, "Not this time", "#e1ebf2", "#10243a"),
  "Phone screen: a berth is free, pontoon C berth 14, held for 30 minutes, with buttons to take it or not");
}

/** What Tomás draws instead of a photo. */
function harbor(): string {
  const boat = (x: number, y: number, hull: string) => `<path d="M${x} ${y}h70l-12 20h-46z" fill="${hull}"/><path d="M${x + 32} ${y - 62}v56h-28zM${x + 38} ${y - 48}v42h22z" fill="#fff"/>`;
  return svg(960, 540, `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f9c78b"/><stop offset="1" stop-color="#f6e6cf"/></linearGradient></defs>
<rect width="960" height="540" fill="url(#s)"/><circle cx="720" cy="190" r="52" fill="#fff3d6"/><path d="M0 280q160-90 330-40t330 0 300 10v90H0z" fill="#7f9fb3"/><rect y="310" width="960" height="230" fill="#3c7ea6"/>
<path d="M0 350q60-14 120 0t120 0 120 0 120 0 120 0 120 0 120 0 120 0v190H0z" fill="#2f6b91"/><rect x="110" y="404" width="760" height="16" fill="#8a6a4a"/><g fill="#6d5238"><rect x="150" y="404" width="12" height="74"/><rect x="390" y="404" width="12" height="74"/><rect x="630" y="404" width="12" height="74"/><rect x="820" y="404" width="12" height="74"/></g>
${boat(180, 378, "#d9573f")}${boat(440, 378, "#1d4e70")}${boat(690, 378, "#e0a030")}<path d="M60 300h26l-4-96h-18z" fill="#fff"/><path d="M62 204h22l-4-22h-14z" fill="#d9573f"/>`, "Drawing of three sailing boats at a pontoon at sunset, with a small lighthouse");
}

/** Two falling notes: 8-bit mono WAV at 8 kHz. */
function chime(): Uint8Array {
  const rate = 8000, n = rate * 1.6, out = new Uint8Array(44 + n), view = new DataView(out.buffer);
  out.set(new TextEncoder().encode("RIFF    WAVEfmt "));
  view.setUint32(4, 36 + n, true);
  [[16, 16, 4], [20, 1, 2], [22, 1, 2], [24, rate, 4], [28, rate, 4], [32, 1, 2], [34, 8, 2]].forEach(([at, v, size]) => (size === 4 ? view.setUint32(at!, v!, true) : view.setUint16(at!, v!, true)));
  out.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, n, true);
  for (let i = 0; i < n; i++) {
    const t = i / rate, second = t > 0.45, since = second ? t - 0.45 : t, hz = second ? 587.3 : 880;
    const ring = Math.sin(2 * Math.PI * hz * t) + 0.35 * Math.sin(4 * Math.PI * hz * t);
    out[44 + i] = 128 + Math.round(70 * ring * Math.min(1, since * 200) * Math.exp(-3.2 * since));
  }
  return out;
}

const PATCH = `--- a/tides/client.ts
+++ b/tides/client.ts
@@ -42,3 +42,6 @@ export async function depthAt(harbor: Harbor, when: Date) {
-  const reading = await provider.reading(harbor.station, when);
-  return harbor.chartDepth + reading.height;
+  const reading = await provider.reading(harbor.station, when).catch(() => null);
+  if (reading) return { depth: harbor.chartDepth + reading.height, source: "live" };
+  // No live reading: use the printed tables, and the lowest tide of the hour to be safe.
+  const table = tideTable(harbor.station, when);
+  return { depth: harbor.chartDepth + table.lowest, source: "table" };
 }
`;
const PROVIDERS = `provider,stations,update every,outage minutes (12 months),price per month
NorthSea Tides (current),410,6 min,212,$90
OpenHarbor Data,1260,10 min,35,$140
Printed tables (fallback),all,yearly,0,$0
`;
const emoji = (body: string, label: string) => svg(64, 64, body, label);

const FILES: Record<string, Drawn> = {
  "tide-errors.svg": { type: "image/svg+xml", width: 640, height: 300, draw: tideErrors },
  "berth-refill.svg": { type: "image/svg+xml", width: 640, height: 200, draw: berthFill },
  "offer-screen.svg": { type: "image/svg+xml", width: 320, height: 560, draw: offerScreen },
  "harbor-sketch.svg": { type: "image/svg+xml", width: 960, height: 540, draw: harbor },
  "offer-chime.wav": { type: "audio/wav", duration: 1.6, draw: chime },
  "tide-fallback.patch": { type: "text/plain", draw: () => PATCH },
  "tide-providers.csv": { type: "text/csv", draw: () => PROVIDERS },
  "moored.svg": { type: "image/svg+xml", draw: () => emoji(`<path d="M32 6v30H12zM36 14v22h16z" fill="#7ab6e0"/><path d="M8 40h48l-8 12H16z" fill="#d9573f"/><path d="M4 56q7-5 14 0t14 0 14 0 14 0" fill="none" stroke="#3f8fc4" stroke-width="4"/>`, "moored") },
  "tidepool.svg": { type: "image/svg+xml", draw: () => emoji(`<circle cx="32" cy="32" r="28" fill="#1d6fa8"/><path d="M32 14l5 12 13 1-10 8 3 13-11-7-11 7 3-13-10-8 13-1z" fill="#f6b26b"/>`, "tidepool") },
};

const made = new Map<string, Uint8Array>();
export function drawFile(name: string): Uint8Array | null {
  const f = FILES[name];
  if (!f) return null;
  const bytes = made.get(name) ?? ((d) => (typeof d === "string" ? new TextEncoder().encode(d) : d))(f.draw());
  made.set(name, bytes);
  return bytes;
}

/** What an attachment says about one of these files, and its record in the demo's files. */
export function sampleFile(name: string) {
  const { type, width, height, duration } = FILES[name]!, size = drawFile(name)!.length;
  return {
    file: { name, type, size, drawn: name },
    about: { name, type, size, ...(width ? { width, height } : {}), ...(duration ? { duration } : {}) },
  };
}

/** A stable file id for a drawn file. */
export const drawnId = (name: string) => `file_sample_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
