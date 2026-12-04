// TwiML builders and jurisdiction/consent disclosure hooks for the P2PMFA guarded-line voice
// bridge (docs/guarded-voice.md, docs/p2pmfa-dependencies.md).
//
// Invariants enforced here:
// - Both the caller and the protected person hear the disclosure announcement and must press 1 to
//   consent before any screening, transcription, model processing, or bridge join can begin.
// - No covert recording (`record="do-not-record"` on every Conference), no voiceprints, and no
//   stored third-party audio.
import { ApiError } from "./errors.ts";

export const DEFAULT_JURISDICTION = "US-ALL-PARTY";

export const JURISDICTIONS: Readonly<Record<string, { label: string; allPartyConsent: true }>> = Object.freeze({
  "US-ALL-PARTY": { label: "United States (all-party consent default)", allPartyConsent: true },
  "US-ONE-PARTY": { label: "United States (all-party disclosure enforced)", allPartyConsent: true },
  "US-CA": { label: "California (all-party consent)", allPartyConsent: true },
  "US-CT": { label: "Connecticut (all-party consent)", allPartyConsent: true },
  "US-DE": { label: "Delaware (all-party consent)", allPartyConsent: true },
  "US-FL": { label: "Florida (all-party consent)", allPartyConsent: true },
  "US-IL": { label: "Illinois (all-party consent)", allPartyConsent: true },
  "US-MD": { label: "Maryland (all-party consent)", allPartyConsent: true },
  "US-MA": { label: "Massachusetts (all-party consent)", allPartyConsent: true },
  "US-MI": { label: "Michigan (all-party consent)", allPartyConsent: true },
  "US-MT": { label: "Montana (all-party consent)", allPartyConsent: true },
  "US-NH": { label: "New Hampshire (all-party consent)", allPartyConsent: true },
  "US-OR": { label: "Oregon (all-party consent)", allPartyConsent: true },
  "US-PA": { label: "Pennsylvania (all-party consent)", allPartyConsent: true },
  "US-WA": { label: "Washington (all-party consent)", allPartyConsent: true },
  CA: { label: "Canada (all-party disclosure enforced)", allPartyConsent: true },
  EU: { label: "European Union (GDPR / all-party consent)", allPartyConsent: true },
  UK: { label: "United Kingdom (all-party consent)", allPartyConsent: true },
});

const xml = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[c]!);

export function validateJurisdiction(raw: unknown): string {
  const j = raw === undefined ? DEFAULT_JURISDICTION : raw;
  if (typeof j !== "string" || !Object.hasOwn(JURISDICTIONS, j)) {
    throw new ApiError("bad_request", `jurisdiction must be one of ${Object.keys(JURISDICTIONS).join(", ")}`);
  }
  return j;
}

export function defaultAnnouncement(jurisdiction: string): string {
  const region = JURISDICTIONS[jurisdiction]?.label ?? jurisdiction;
  return `This call is routed through a SubEtha guarded-line bridge under ${region} disclosure rules. Automated safety screening may assist once all parties consent. No covert recording, voiceprints, or stored audio are kept. Press 1 to consent and continue, or hang up to decline.`;
}

export function validateAnnouncement(raw: unknown, jurisdiction: string): string {
  if (raw === undefined || raw === null) return defaultAnnouncement(jurisdiction);
  if (typeof raw !== "string") throw new ApiError("bad_request", "announcement must be a string");
  const trimmed = raw.trim();
  if (trimmed.length < 20 || trimmed.length > 600) {
    throw new ApiError("bad_request", "announcement must be 20–600 characters and disclose screening and consent");
  }
  if (!/consent/i.test(trimmed)) {
    throw new ApiError("bad_request", "announcement must explicitly mention consent");
  }
  return trimmed;
}

/**
 * Mandatory disclosure + DTMF consent gather played to each party BEFORE screening or joining.
 * If the caller presses nothing (timeout), Twilio redirects to `failUrl` which fails closed.
 */
export function announcementTwiml(announcement: string, consentUrl: string, failUrl: string): string {
  return `<Response><Gather numDigits="1" timeout="15" action="${xml(consentUrl)}" method="POST"><Say voice="Polly.Joanna">${xml(announcement)}</Say></Gather><Redirect method="POST">${xml(failUrl)}</Redirect></Response>`;
}

/** Neutral waiting TwiML after a party has consented while the other party or screening completes. */
export function waitingScreenTwiml(waitUrl?: string): string {
  const say = "<Say voice=\"Polly.Joanna\">Thank you for consenting. Please wait while the guarded line completes verification.</Say>";
  return waitUrl
    ? `<Response>${say}<Pause length="10"/><Redirect method="POST">${xml(waitUrl)}</Redirect></Response>`
    : `<Response>${say}<Pause length="30"/></Response>`;
}

/** Neutral hold TwiML when screening flags/fails closed or the protected party requests a hold. */
export function holdTwiml(reason = "Please hold while the protected party reviews this call."): string {
  return `<Response><Say voice="Polly.Joanna">${xml(reason)}</Say><Pause length="30"/></Response>`;
}

/**
 * Joins both consented, screened legs into a private two-party Twilio Conference.
 * Explicitly sets `record="do-not-record"` so no covert recording ever occurs.
 */
export function joinConferenceTwiml(conferenceName: string, statusCallbackUrl: string): string {
  return `<Response><Say voice="Polly.Joanna">Consent confirmed and safety check passed. Connecting your call now.</Say><Dial><Conference record="do-not-record" beep="true" startConferenceOnEnter="true" endConferenceOnExit="true" statusCallback="${xml(statusCallbackUrl)}" statusCallbackEvent="end leave">${xml(conferenceName)}</Conference></Dial></Response>`;
}

/** Polite termination TwiML. */
export function hangupTwiml(message: string): string {
  return `<Response><Say voice="Polly.Joanna">${xml(message)}</Say><Hangup/></Response>`;
}
