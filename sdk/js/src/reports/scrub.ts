// Removes secrets and personal details from text before it is kept or shown (REPORTS_PLAN.md). It
// errs towards removing: a report missing a word is still useful, one holding a token is not safe.

export const REMOVED = "[removed]";

/** An app's own patterns, or a function giving exact values it knows are secret right now. */
export type ScrubRule = RegExp | (() => Iterable<string | null | undefined>);

const SECRET_WORDS = String.raw`authorization|proxy-authorization|cookie|set-cookie|dpop|pass(?:word|wd|phrase|code)|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|client[_-]?secret|credential|session(?:[_-]?id)?|otp|pin|ticket|nonce|assertion|signature|recovery[_-]?(?:code|key|phrase)?|seed|mnemonic|jwt|jwe|jwk`;
const NAMED = `[\\w-]*(?:${SECRET_WORDS})s?`;

const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  [/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g, REMOVED],
  // Addresses: no user, query or fragment, whatever they hold. A stack frame keeps its line and column.
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s\/?#"'<>@]*@)?([^\s?#"'<>()]*)([?#][^\s"'<>()]*)?/gi, (_m, scheme, user, rest, extra) => scheme + (user ? `${REMOVED}@` : "") + rest + (extra ? extra[0] + REMOVED + (/(?::\d+){1,2}$/.exec(extra)?.[0] ?? "") : "")],
  [/(\/[\w.~%@:+-][^\s?#"'<>()]*)([?#])(?!\[removed\])[^\s"'<>()]+/g, `$1$2${REMOVED}`],
  [/\bdata:[^\s"'<>]+/gi, REMOVED],
  // Headers take the rest of their line; other named values take one value.
  [/\b((?:proxy-)?authorization|(?:set-)?cookie|dpop)(["']?\s*[:=]\s*)[^\r\n]+/gi, `$1$2${REMOVED}`],
  [/\b(bearer|basic|dpop|token)(\s+)([A-Za-z0-9._~+\/=-]{8,})/gi, (m, kind, gap, value) => (/^[a-z]+[.]?$/.test(value!) ? m : `${kind}${gap}${REMOVED}`)],
  [new RegExp(`(${NAMED}["']?\\s*[:=]\\s*)("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;}&]+)`, "gi"), `$1${REMOVED}`],
  [/(["'](?:d|k|p|q|dp|dq|qi)["']\s*:\s*)["'][^"']*["']/g, `$1${REMOVED}`],
  [/\b((?:verification |one-time |sign-in |login |access )?(?:code|otp|pin)(?: is|:|=)?\s*)(\d{3}[ -]?\d{3}|\d{4,10}|[A-Z0-9]{4}-[A-Z0-9]{4})\b/gi, `$1${REMOVED}`],
  // Well-known shapes: JWTs and JWEs, SubEtha and devicebasedauth.org keys, secret topics, and other services' keys.
  [/\beyJ[\w-]*(?:\.[\w-]*)*/g, REMOVED],
  [/\b(?:se|dba[a-z]*|sk|pk|rk|whsec|gh[a-z]|github_pat|glpat|npm|xox[a-z]|hf)[_-][A-Za-z0-9_-]{8,}/g, REMOVED],
  [/\bt_[a-z2-7]{26}\b/g, REMOVED],
  [/\b(?:AKIA|ASIA|AIza)[A-Za-z0-9_-]{12,}/g, REMOVED],
  [/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, REMOVED],
  // Telephone and card numbers, and network addresses.
  [/\+\d[\d\s().-]{7,18}\d/g, REMOVED],
  [/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g, REMOVED],
  [/\b(?:\d{4}[ -]){3}\d{1,7}\b|\b\d{10,19}\b/g, REMOVED],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, REMOVED],
];

/** Letters and digits in one run, or letters changing case too often to be words. */
function looksRandom(s: string): boolean {
  if (/\d/.test(s) && /[a-z]/i.test(s)) return true;
  const turns = s.match(/[a-z](?=[A-Z])|[A-Z](?=[a-z])/g)?.length ?? 0;
  return turns > s.length / 4;
}

function known(text: string, rules: readonly ScrubRule[]): string {
  let out = text;
  // The app's exact values go first, before anything else can cut one in half.
  for (const r of rules) {
    if (r instanceof RegExp) out = out.replace(r.global ? r : new RegExp(r.source, `${r.flags}g`), REMOVED);
    else for (const v of r()) if (v && v.length >= 3) out = out.split(v).join(REMOVED);
  }
  for (const [re, to] of RULES) out = out.replace(re, to as string);
  return out;
}

export function scrub(text: string, rules: readonly ScrubRule[] = []): string {
  return known(text, rules).replace(/[A-Za-z0-9_+=-]{20,}/g, (s) => (looksRandom(s) ? REMOVED : s));
}

/** For an id the service made for support, such as a request id: kept if it is one, unless its shape is a secret's. */
export function scrubId(id: string, rules: readonly ScrubRule[] = []): string {
  return /^[\w.:-]{1,64}$/.test(id) ? known(id, rules) : REMOVED;
}

const PRIVATE_NAME = new RegExp(`^(?:${NAMED}|(?:text|body|content|contents|message|subject|title|email|phone|address|name|handle|value|input|output|query|hash|fragment|d|k))$`, "i");
/** May a step's detail with this name be kept? Values people type or read are not. */
export const isPrivateName = (name: string): boolean => PRIVATE_NAME.test(name);

/** Only the path of an address, with its host when it isn't this page's. */
export function pathOnly(address: string, base: string | undefined, rules: readonly ScrubRule[] = []): string {
  try {
    const u = new URL(address, base ?? "http://page.invalid"), here = base && new URL(base).host;
    const path = scrub(u.pathname, rules);
    return !here || u.host === here || u.host === "page.invalid" ? path : `${u.host}${path}`;
  } catch {
    return REMOVED;
  }
}
