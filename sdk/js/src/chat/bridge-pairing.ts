// Chat bridge pairing (spec/chat.md §5.2): what a bridge's device signs when its AI client asks
// the relay to pair it with a linked member, and the short code the bridge's operator and the
// approving member compare. Shared by the relay, the bridge and its CLI.
import { base32Encode, base64urlEncode, utf8 } from "../protocol/encoding.ts";
import type { DeviceKey } from "../protocol/sign.ts";

export const CHAT_BRIDGE_PROOF_DOMAIN = "subetha-chat-bridge-v1\n";

/**
 * What a bridge's device signs to ask to act for `handle` in `workspace`: the domain, workspace,
 * member handle, device id and the bridge's public MCP endpoint ("" for none), each on a line.
 */
export function chatBridgeProofMessage(workspace: string, handle: string, deviceId: string, endpoint: string | null | undefined): Uint8Array {
  return utf8.encode(`${CHAT_BRIDGE_PROOF_DOMAIN}${workspace}\n${handle}\n${deviceId}\n${endpoint ?? ""}`);
}

/** The bridge device's pairing signature (base64url), for POST /v1/chat/{ws}/bridges (MCP chat_bridge_pair). */
export async function chatBridgeProof(workspace: string, handle: string, device: DeviceKey, endpoint: string | null | undefined): Promise<string> {
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, device.privateKey, chatBridgeProofMessage(workspace, handle, device.deviceId, endpoint).slice().buffer as ArrayBuffer);
  return base64urlEncode(new Uint8Array(sig));
}

/**
 * The code a bridge shows its operator and the approval page shows the member (`ABCD-EFGH`): the
 * first 40 bits of SHA-256("subetha-chat-bridge-code-v1\n" + device id), base32. Matching codes
 * mean the member approves the device the operator actually runs, not one an injected prompt named.
 */
export async function chatBridgeVerificationCode(deviceId: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(`subetha-chat-bridge-code-v1\n${deviceId}`).slice().buffer as ArrayBuffer));
  const s = base32Encode(h.slice(0, 5)).toUpperCase();
  return `${s.slice(0, 4)}-${s.slice(4, 8)}`;
}
