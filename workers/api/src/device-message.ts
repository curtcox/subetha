// A devicebasedauth.org device message that pays its own way (spec §8.3): the body of an otherwise
// unauthenticated publish is { message, credential }, and the message's signed `via` names this relay
// and topic. The device that signed it is then the publisher, under its subetha:publish grant, so
// whoever carries it needs no credential and can't put it anywhere else. A pair without such a
// `via` is ordinary text: it authorizes nothing here.
import { DBA_AUDIENCE, messageDevice } from "./dba.ts";
import { accountStub } from "./durable/account.ts";
import { ApiError } from "./errors.ts";
import type { ParsedPublish } from "./ntfy.ts";
import type { Env, Principal } from "./types.ts";
import { credentialDeviceKeyId } from "./vendor/devicebasedauth/device-key.js";
import { MESSAGE_REPLAY_TTL } from "./vendor/devicebasedauth/message.js";

/** Everything the carrier may send with it: anything else would be the carrier's word at the device's cost. */
const PLAIN = new Set(["topic", "message", "content_type"]);

export interface CarriedMessage {
  principal: Principal;
  /** Who published it, for the envelope's relay-attested `from` (spec §2.1). */
  from: { account: string; kind: "bot"; device: string };
  /** Takes the message's one use; throws when it was already published this way. */
  claim(): Promise<void>;
}

/** The pair in a publish's text, when its message names an address on this relay. */
function pairOf(text: unknown): { message: string; credential: string; via: string } | null {
  if (typeof text !== "string" || !text.trimStart().startsWith("{")) return null;
  try {
    const { message, credential } = JSON.parse(text) as Record<string, unknown>;
    if (typeof message !== "string" || typeof credential !== "string") return null;
    // Only read here to tell whether the message asks for this; messageDevice verifies it.
    const { via } = JSON.parse(atob(message.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { via?: unknown };
    return typeof via === "string" && via.startsWith(`${DBA_AUDIENCE}/`) ? { message, credential, via } : null;
  } catch {
    return null;
  }
}

export async function carriedMessage(env: Env, parsed: ParsedPublish): Promise<CarriedMessage | null> {
  const { envelope, route } = parsed;
  const pair = pairOf(envelope.message);
  if (!pair) return null;
  if (pair.via !== `${DBA_AUDIENCE}/${envelope.topic}`) throw new ApiError("forbidden", "this device message names another topic (its via claim)", { code: "wrong_via" });
  const extra = Object.keys(envelope).filter((k) => !PLAIN.has(k));
  const routed = route.mode !== "any" || route.maxCost !== null || route.deny.length > 0 || route.allow !== null || route.deadlineS !== null;
  if (extra.length || routed || parsed.file || parsed.uploads) throw new ApiError("bad_request", "a device message that authorizes its own publish is sent as plain text, with no other fields, files or routing");
  const { principal, payload, message } = await messageDevice(env, pair.message, pair.credential);
  const accountId = principal.accountId!;
  return {
    principal,
    from: { account: accountId, kind: "bot", device: credentialDeviceKeyId(payload) },
    claim: async () => {
      if (!(await accountStub(env, accountId).claimNonce(`dbam:${payload.cnf!.jkt}:${message.jti}`, MESSAGE_REPLAY_TTL * 1000))) {
        throw new ApiError("conflict", "this device message was already published", { dba_code: "replayed_message" });
      }
    },
  };
}
