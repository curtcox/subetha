# Push in production: Web Push, FCM, APNs

The relay already sends all three (`workers/api/src/delivery/{webpush,fcm,apns,push}.ts`,
BYO credentials in `push-credentials.ts`, [docs/transports.md](docs/transports.md#web-push)).
None is configured in staging or production: `GET /v1/status` reports `webpush`, `fcm` and
`apns` as `false`, and `GET /v1/config` has no `vapid_public_key`. This file lists what's left
before each one works end to end in production.

## Decisions

| # | Decision |
|---|---|
| P1 | **BYO credentials are the product for native apps.** A developer pushes to their own iOS or Android app with their own APNs key or Firebase service account (`POST /v1/push/credentials`). The operator's keys can only reach apps in SubEtha's own Apple team and Firebase project. |
| P2 | **The operator's APNs and FCM keys serve SubEtha's sample apps** (the Doorbell samples, bundle id and application id `us.subetha.sample.doorbell`), so the samples show push working with no BYO setup. |
| P3 | **Web Push uses the operator's VAPID keys** for every browser, including static web apps through devicebasedauth.org (`subetha:notify`). |
| P4 | **APNs: test direct sends from the Worker first, then fall back to the relay.** If a Worker's `fetch()` can't reach APNs over HTTP/2, host `gateways/apns-relay` at `apns-relay.subetha.us`. |

## Where things stand

| Piece | State |
|---|---|
| Senders, payload trimming, dead-token cleanup, BYO credentials | Done, with Miniflare tests |
| Browser side: `/sw.js`, `subscribeWebPush()`, the console's "Notify this browser" button, DBA device-owned `webpush` endpoints | Done; never run against a real push service |
| APNs relay (`gateways/apns-relay`) | Done, with tests; not hosted. It has one upstream, so sandbox and production need two instances, or the change in step 5. |
| Native SDKs (Swift, Kotlin, Flutter, React Native) | No helper to register a push token. Python and TypeScript have `create_endpoint`/`createEndpoint`. |
| Sample apps | None asks for notification permission or registers a token |
| DBA devices | Can register only their own `webpush` endpoints, not `apns` or `fcm` (`notify.ts`) |
| Web app manifests | Done for the console and chat |
| `/v1/status` | Reports only the operator's credentials; BYO pushes work even when it says `false` (documented in docs/transports.md) |

## Steps

Steps 1 and 2 need no Apple or Google account and can start now, and so can the relay changes
in step 5 (the relay holds no Apple credentials). Do every step in staging
before production, with separate keys for each environment.

### 1. Web Push

1. Generate keys once per environment: `node workers/api/scripts/vapid-keys.mjs`. Never rotate
   them, because rotating breaks every browser subscription. Keep a copy outside GitHub (for
   example, in a password manager), since GitHub secrets can't be read back.
2. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` as GitHub Environment secrets
   in `staging` and `production`. Push services contact `VAPID_SUBJECT` about abuse, so use an
   address that's read, such as `mailto:ops@subetha.us` (forwarded by Email Routing).
3. Deploy (any push to `main`), then check that `/v1/config` returns `vapid_public_key` and
   `/v1/status` reports `webpush: true`.
4. ~~Web app manifests~~: done. The console (`/console/manifest.webmanifest`) and chat
   (`/chat/manifest.webmanifest`) install as standalone web apps with 192, 512 and 180 px icons,
   which iOS 16.4+ needs before it allows Web Push. On an iPhone not opened from the Home
   Screen, "Notify this browser" says how to add it.
5. Live checks, each with "Notify this browser" and a publish:
   - Desktop: Chrome, Firefox, Edge and Safari on macOS.
   - Android Chrome.
   - iOS Safari, with the console added to the home screen.

   On each, check three things:
   - Clicking the notification opens the click URL and, once step 2.4 is done, acks, so
     escalation stops.
   - A priority 5 message stays on screen.
   - Unsubscribing in the browser, then publishing again, deletes or unverifies the endpoint
     after a 404 or 410.
6. Check the same flow for a static web app through the DBA frame (`subetha:notify`), and for a
   chat member's inbox routed to Web Push (`docs/chat-operations.md`'s launch checklist).

### 2. Code gaps (no accounts needed)

1. **SDK helpers** in Swift, Kotlin, Flutter and React Native: `registerPush(kind, token,
   topics, credentialId?)`. It creates the endpoint, or reuses one with the same address, and
   subscribes it. Add an unregister call as well. docs/transports.md should then describe them.
2. **Device-owned native endpoints:** let a DBA device with `subetha:notify` register its own
   `apns` or `fcm` endpoint, as it already can for `webpush`. Then apps signed in through DBA
   need no API token. Update `notify.ts`, docs/devices.md and the OpenAPI.
3. **Notification handling** in the samples and docs: read the `subetha` payload (APNs custom
   key; FCM `data.subetha`), fetch the full message by id when `truncated` is set, and ack with
   `POST /v1/ack`.
4. **Ack from the notification:** `/sw.js` opens the click URL but can't ack, because a service
   worker holds no credential. Put a per-message ack token in the push payload, as SMS acks do
   with `ackToken`, and have the service worker call it on click. Then a click stops escalation
   even when the page it opens doesn't ack.
5. **Status (optional):** report BYO-capable transports in `/v1/status` separately from the
   operator's credentials (docs/transports.md explains the difference for now).

### 3. Accounts and credentials

These steps are written for someone starting from nothing. Skip what already exists.

**Apple (APNs)**
1. Join the Apple Developer Program ($99 a year). An organization needs a D-U-N-S number;
   approval can take days.
2. In Certificates, Identifiers & Profiles, register the bundle id
   `us.subetha.sample.doorbell` with the Push Notifications capability.
3. Create an APNs auth key (Keys → +, enable APNs) and download the `.p8`. It can be downloaded
   only once, and a team can have at most two. Record the Key ID and the Team ID. One key works for
   sandbox and production and for every app in the team.
4. Set `APNS_KEY_P8`, `APNS_KEY_ID`, `APNS_TEAM_ID` and `APNS_TOPIC=us.subetha.sample.doorbell`
   in each GitHub Environment.

**Google (FCM)**
1. Create one Firebase project per environment (for example `subetha-staging` and
   `subetha-production`; the free Spark plan includes FCM). A project can be added to an
   existing Google Cloud project.
2. Register the Android app `us.subetha.sample.doorbell` and download `google-services.json`. To
   send to iOS through FCM as well, register the iOS app and upload the APNs `.p8` key under
   Project settings → Cloud Messaging.
3. Project settings → Service accounts → Generate new private key. If the organization policy
   `iam.disableServiceAccountKeyCreation` blocks this (it's on by default in new Google Cloud
   organizations), turn it off for this project. Or use a dedicated service account with the
   role "Firebase Cloud Messaging API Admin".
4. Set `FCM_SERVICE_ACCOUNT` (the whole JSON) in each GitHub Environment.

### 4. Sample apps register for push

| Sample | Work |
|---|---|
| iOS (`samples/ios`) | Push capability and `aps-environment` entitlement in `project.yml`, `UNUserNotificationCenter` permission, `registerForRemoteNotifications`, send the hex token with the SDK helper |
| Android (`samples/android`) | Firebase Messaging, `google-services.json` (from the project for the environment it targets), `POST_NOTIFICATIONS` permission (Android 13+), send the token on start and from `onNewToken` |
| Flutter (`samples/flutter`) | `firebase_messaging` for both platforms (FCM for iOS too), or APNs on iOS |
| React Native (`samples/react-native`, Expo) | `expo-notifications` `getDevicePushTokenAsync()` for the native APNs/FCM token, not an Expo push token |

`mobile.yml` builds must keep working without Firebase files: use a placeholder config or skip
the push setup when the files are absent. Debug builds from Xcode get **sandbox** tokens, but the
operator's APNs credentials always send to production. So test the operator path with a
TestFlight or ad hoc build, and test sandbox with a BYO credential that has `sandbox: true`.

### 5. APNs transport

1. In staging, with no `APNS_ENDPOINT` set, send to a real device token
   (`POST /v1/endpoints/{id}/test`). If the trace shows the push accepted (`apns_id` in the
   detail) and it arrives, the Worker reaches APNs directly. Record the result in
   docs/transports.md and stop here.
2. If not, host the relay. Workers Paid already includes Cloudflare Containers, which can serve
   the existing `Dockerfile` at `apns-relay.subetha.us`. A small VPS or Fly.io works too. Set
   `APNS_ENDPOINT` and `APNS_RELAY_SECRET` (and the relay's `RELAY_SECRET`).
3. BYO credentials with `sandbox: true` go to `APNS_SANDBOX_ENDPOINT`. Either run a second relay
   with `APNS_UPSTREAM=https://api.sandbox.push.apple.com`, or (recommended) let one relay serve
   both, picking the upstream by path prefix (`/sandbox/3/device/…`), and set
   `APNS_SANDBOX_ENDPOINT=https://apns-relay.subetha.us/sandbox`.
4. Add the relay's monthly cost to `pricing/fixed-costs.yaml` and regenerate the price table.
   Monitor its `/health`, for example from `nightly.yml` or the status page.

### 6. Acceptance in production

For each transport, using the operator's credentials and then a BYO credential:
- A publish arrives on a real device. The trace shows the attempt and its cost, and the ack stops
  escalation.
- A message over the payload limit arrives trimmed (`truncated: true`), and the app fetches the
  rest.
- An uninstalled app's token is removed after the push service rejects it.
- A revoked key shows as a permanent failure in traces: APNs `403 InvalidProviderToken`, FCM
  `401`/`403`. Write a key-rotation runbook in `infra/secrets.md`: a new APNs key or FCM service
  account key, set in GitHub, then deploy. Never rotate VAPID.

Then update PLAN.md §14 and docs/transports.md, and remove this file.
