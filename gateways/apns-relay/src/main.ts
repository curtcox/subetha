// Entry point: PORT (default 8080), RELAY_SECRET (required), APNS_UPSTREAM (default production
// APNs) for /3/device/…, APNS_SANDBOX_UPSTREAM (default sandbox APNs) for /sandbox/3/device/….
import { createRelay, DEFAULT_SANDBOX_UPSTREAM, DEFAULT_UPSTREAM } from "./relay.ts";

const port = Number(process.env.PORT ?? 8080);
const upstream = process.env.APNS_UPSTREAM || DEFAULT_UPSTREAM;
const sandboxUpstream = process.env.APNS_SANDBOX_UPSTREAM || DEFAULT_SANDBOX_UPSTREAM;
const relay = createRelay({ secret: process.env.RELAY_SECRET ?? "", upstream, sandboxUpstream });
relay.listen(port, () => console.log(`apns-relay listening on :${port} → ${upstream} (sandbox: ${sandboxUpstream})`));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => relay.close(() => process.exit(0)));
