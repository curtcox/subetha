import { describe, expect, it } from "vitest";
import { browserName } from "../src/protocol/index.ts";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";

describe("browserName", () => {
  it.each([
    [`${MAC} Version/18.5 Safari/605.1.15`, "Safari on Mac"],
    [`${IPHONE} Version/18.5 Mobile/15E148 Safari/604.1`, "Safari on iPhone"],
    [`${IPHONE} Mobile/15E148`, "Safari on iPhone"], // a Home Screen app
    [`${IPHONE} CriOS/140.0 Mobile/15E148 Safari/604.1`, "Chrome on iPhone"],
    [WIN, "Chrome on Windows"],
    [`${WIN} Edg/140.0.0.0`, "Edge on Windows"],
    [`${WIN} OPR/120.0.0.0`, "Opera on Windows"],
    ["Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox on Linux"],
  ])("%s", (ua, name) => expect(browserName(ua)).toBe(name));

  it("names nothing it doesn't know", () => {
    for (const ua of ["curl/8.7.1", "", null, undefined]) expect(browserName(ua)).toBeNull();
  });
});
