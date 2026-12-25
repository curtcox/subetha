// A name people recognize for a browser ("Safari on iPhone"), from its User-Agent: for lists where
// they pick out one of their devices.
const first = (ua: string, names: [RegExp, string][]) => names.find(([re]) => re.test(ua))?.[1];

/** Null when the User-Agent isn't a browser's this knows. An iPad's Safari says it is a Mac. */
export function browserName(userAgent: string | null | undefined): string | null {
  const ua = userAgent ?? "";
  // Order matters: Edge and Opera also say Chrome, Chrome also says Safari, and Android says Linux.
  const app = first(ua, [[/Edg(e|A|iOS)?\//, "Edge"], [/OPR\//, "Opera"], [/Firefox\/|FxiOS\//, "Firefox"], [/Chrome\/|CriOS\//, "Chrome"], [/Safari\/|AppleWebKit\//, "Safari"]]);
  const os = first(ua, [[/iPhone|iPod/, "iPhone"], [/iPad/, "iPad"], [/Android/, "Android"], [/Macintosh/, "Mac"], [/Windows/, "Windows"], [/CrOS/, "ChromeOS"], [/Linux/, "Linux"]]);
  return app ? (os ? `${app} on ${os}` : app) : null;
}
