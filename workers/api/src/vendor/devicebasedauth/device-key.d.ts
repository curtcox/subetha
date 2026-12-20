// Types for the parts of the vendored device-key.js that subetha uses (ours).
import type { DbaPayload } from "./site.js";
/** The device's key id (dk_…), the same in every account and after renewal. */
export function credentialDeviceKeyId(payload: DbaPayload): string;
