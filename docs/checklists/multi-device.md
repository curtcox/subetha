# Real-device multi-device checklist

Manual verification for `^md-real-devices` (`^multi-device`): one account (`@handle`) across
**iPhone/iPad Safari**, the **iOS Home Screen console app** (which has separate storage from
Safari), **Mac Chrome**, **Mac Safari**, and the **Mac command line**.

Every sign-in method must reach the same account (never silently creating a second account), Web
Push must arrive on both Mac and iPhone/iPad, and signing out on one device must leave the others
signed in.

## Before you start

- [ ] Have one existing SubEtha account (`@handle`) linked to your `devicebasedauth.org` account
  (header shows `@handle` and `devicebasedauth.org acct_…`).
- [ ] Pick or create a test topic on that account (for example `@handle/device-check`).
- [ ] On the Mac, have Chrome, Safari, the `dba` CLI, and the `subetha` CLI installed.
- [ ] On the iPhone or iPad, have Safari ready (iOS 16.4+ for Home Screen Web Push).

## 1. Mac browsers (Chrome and Safari)

- [ ] **DBA alone (Mac Safari):** Open `https://subetha.us/console/`, click **Sign in with
  devicebasedauth.org** (or **Yes, use my other device** using Chrome's **Devices → Add a phone or
  computer → Show the code**). Confirm the header shows the same `@handle` and
  `devicebasedauth.org acct_…`, and **Topics** lists `@handle/device-check`.
- [ ] **Google / GitHub sign-in (if used):**
  - [ ] Before linking a Google or GitHub sign-in to the account, try signing in with it in a
    private window (`More ways to sign in`). Confirm it stops on **Do you already have an account? /
    Nothing has been created yet.** and creates no stray account.
  - [ ] On the signed-in browser, open **Devices → Google and GitHub sign-ins → Add a Google or
    GitHub sign-in** and link Google and/or GitHub.
  - [ ] Sign in with that Google or GitHub account in another browser (or private window) and
    confirm it opens the same `@handle` account immediately.

## 2. Mac command line

- [ ] Enroll this Mac with DBA if not already enrolled:
  ```bash
  dba enroll --aud subetha.us --action subetha:publish --action subetha:subscribe
  ```
- [ ] Attach the CLI signing key and check identity:
  ```bash
  subetha login
  subetha whoami
  ```
- [ ] Confirm `subetha whoami` shows the same `@handle` account.
- [ ] Publish a test message and confirm it appears in the console's **Send / receive → Live
  inbox** subscribed to `@handle/device-check`:
  ```bash
  subetha pub @handle/device-check "hello from mac cli"
  ```

## 3. iPhone / iPad: Safari tab vs. Home Screen app

- [ ] **iOS Safari tab:** Open `https://subetha.us/console/` in Safari.
  - [ ] Sign in via **Yes, use my other device** (from Mac **Devices → Add a phone or computer →
    Show the code**), or via **Sign in with devicebasedauth.org** / linked Google or GitHub.
  - [ ] Confirm the header shows the same `@handle` and `devicebasedauth.org acct_…`, with no
    account-creation prompt.
  - [ ] Under **Send / receive → Live inbox**, confirm Safari shows the **Add to Home Screen**
    guidance for notifications (the Web Push button is hidden in a regular iOS Safari tab).
- [ ] **iOS Home Screen app (separate sign-in):**
  - [ ] In iOS Safari on `https://subetha.us/console/`, tap **Share → Add to Home Screen** and open
    the new Home Screen icon.
  - [ ] Confirm the Home Screen app opens in its own standalone session (signed out even though
    Safari is signed in).
  - [ ] Sign in via **Yes, use my other device** (or DBA / linked Google or GitHub) and confirm it
    reaches the same `@handle` account.
  - [ ] Confirm the **Notify this browser for these topics (Web Push)** button is visible in the
    Home Screen app.

## 4. Web Push on both Mac and iPhone/iPad

- [ ] In the **iOS Home Screen app**, enter `@handle/device-check` in **Live inbox**, click
  **Notify this browser for these topics (Web Push)**, and allow notifications.
- [ ] In a **Mac browser** (Chrome or Safari), enter `@handle/device-check` in **Live inbox**, click
  **Notify this browser for these topics (Web Push)**, and allow notifications.
- [ ] Background or lock the iPhone/iPad and send a message from the Mac CLI (or the other Mac
  browser):
  ```bash
  subetha pub @handle/device-check "multi-device push check" -t "SubEtha check"
  ```
- [ ] Confirm the push notification arrives on **both** the iPhone/iPad and the Mac.

## 5. Sign-out and single-device revocation

- [ ] **Sign out on one device:** Click **Sign out** in iOS Safari.
  - [ ] Confirm iOS Safari returns to the sign-in screen.
  - [ ] Reopen the **iOS Home Screen app**, reload **Mac Chrome** and **Mac Safari**, and run
    `subetha whoami` on the Mac — confirm all of them remain signed in to `@handle`.
- [ ] **Revoke one device from another (lost-device check):**
  - [ ] Sign back in on iOS Safari so it has an active console token.
  - [ ] On the Mac console, open the **Tokens** tab. Confirm the Mac's own row is marked
    `(this browser)` and the iPhone/iPad row is identifiable (e.g. `Console sign-in: Safari on
    iPhone`).
  - [ ] Revoke the iPhone/iPad Safari token from the Mac.
  - [ ] Reload iOS Safari and confirm it returns to the sign-in screen, while the Mac console and
    iOS Home Screen app remain signed in.
- [ ] **CLI logout:** Run `subetha logout` on the Mac (optional) and confirm browser consoles stay
  signed in. (Re-run `subetha login` afterward if you use the CLI daily.)

## 6. Clean up

- [ ] Delete the temporary `@handle/device-check` topic (and its test Web Push endpoints if you
  don't want to keep them).
- [ ] Record the date, OS/browser versions, and result in `TASKS.md` (`npx tasklines done
  md-real-devices --note '...'`).
