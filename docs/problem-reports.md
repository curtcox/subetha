# Problem reports

Any app can let a person tell its owner that something went wrong, signed in or not. Nothing is sent
until the person has seen exactly what would be sent and pressed **Send report**. The design is in
[REPORTS_PLAN.md](https://github.com/curtcox/subetha/blob/main/REPORTS_PLAN.md).

## For the person sending one

**What is sent.** The app's name and version, the page you were on (without anything after `?` or `#`), your
browser and language, screen size, the last steps you took, the errors and failed requests the app saw, and
what you write yourself. The app removes passwords, keys, sign-in codes, email addresses and phone numbers
first. It can't know that ordinary words are private, so read the text before you send it.

**Who can read it.** Only the app's owner, and the people and agents the owner gave a key to. It is encrypted
on your device. SubEtha carries it but can't open it, and doesn't show anyone that you sent one. SubEtha
does see when a report was sent, its size, which app's topic it is for, and your network address, which it keeps
only as a keyed hash, for less than two days, to stop floods.

**How long it is kept.** 30 days, unless the app says otherwise when you send it, and never more than 90.

**How to have it removed.** Every report has a number, such as `R-7K2M9QX4TB1C`. Give it to the app's owner and
ask them to delete it. SubEtha can't tell whose a report is, so it can't find yours for you.

**How many you can send.** 5 an hour and 20 a day from one device, for each app, free of charge. After that, or
without a connection, the app offers to copy or save the report so you can send it another way.

## For an app's owner

Use a topic of your own for each app. **A fork must use its own owner's topic**, or its people's reports go to
somebody else; an app with no topic in its configuration shows no button.

1. Turn reports on. This makes the key that opens them and keeps it on your device:

   ```bash
   subetha reports init @you/myapp-reports
   ```

   Or use **Reports → Take reports on a topic** in the [console](https://subetha.us/console/), which gives you the
   key as a file. Keep a copy of the key file somewhere safe. Without it nobody can read the reports, SubEtha included.

   If something else will open the reports, such as a service of yours that keeps the key, give its public key
   instead. Nothing is then kept on your device: `subetha reports init @you/myapp-reports --key '{"kty":"EC","crv":"P-256","x":"…","y":"…"}'`

2. Put the line it prints in the app's configuration, and add the client. It holds the topic, the public key and how
   many days a report is kept, which the app tells people; print it again if you change the topic's `retention_days`. Copy
   `reports.js` from the [SDK's release](sdks.md) into your own site, so that it loads nothing from elsewhere:

   ```js
   import { Reporter, openReportDialog, watchErrors } from "./reports.js";

   const reporter = new Reporter({ app: "My app", version: "1.4.0", topic: "@you/myapp-reports", key: { kty: "EC", crv: "P-256", x: "…", y: "…" } });
   watchErrors(reporter);                       // offers a report after an uncaught error
   reporter.step("opened a file", { kind: "csv" });
   if (reporter.enabled) button.onclick = () => openReportDialog(reporter);
   ```

   A site with a Content Security Policy needs `connect-src https://subetha.us`. Record what was done,
   never what was typed. Say in your app's privacy notes what a report holds and who reads it.

3. Read them in the console's **Reports** tab, or with `subetha reports list` and `subetha reports show`.

You pay for each report taken and for the days it is kept ([pricing](pricing.md)), at most $0.02 a day for a topic unless
you change `daily_cap_micros`. The other limits are in the topic's `reports` policy ([tokens and policies](tokens.md)).

### Letting an agent read them

Give it a token that can only subscribe to that topic, and the key file's contents:

```bash
subetha token create --scopes subscribe:@you/myapp-reports --name "report reader"
```

It runs `subetha reports mcp @you/myapp-reports` as a local MCP server, with `SUBETHA_TOKEN` and `SUBETHA_REPORTS_KEY`
set. It can list, read and mark reports, but not delete them. **Strangers write reports.** The tools tell the
agent to treat them as data; still, don't give an agent that reads them more access than that work needs.

### Letting an agent set them up

Start the server with `--setup` and it can also turn reports on and change the key:

```bash
subetha reports mcp @you/myapp-reports --setup
```

`reports_init` makes the key, saves its file on your device and answers with the line for the app's configuration and the
file's path, never the private key. `reports_rotate` makes a new key. Use `--setup` only for an agent you want to do this:
taking reports costs you money. An agent that reads reports doesn't need it.

It needs a credential that may change the topic: a `topics` token, or better, a
[devicebasedauth.org](https://devicebasedauth.org) device (`--dba`), where **you approve every change**:

```bash
dba enroll --aud subetha.us \
  --grant '{"actions":["subetha:reports:setup"],"resources":["@me/myapp-reports"],"limits":{"spend_usd_per_month":1},"require":{"gates":[{"any":["owner"],"timeout_s":600}]}}' \
  --grant '{"actions":["subetha:subscribe"],"resources":["@me/myapp-reports"],"limits":{"spend_usd_per_month":1}}'
subetha reports init @me/myapp-reports --dba
```

The same device works without an agent, as in the last line. A device can't raise what reports may cost in a day.

An agent connected to SubEtha's hosted MCP server has `get_report_settings` and `set_report_settings` with the same grant.
They take a public key, so make the key on your device first.

### Taking access back

To take the access back, revoke the token, then run `subetha reports rotate` and ship the new public key.

## For the operator of a relay

The console, chat and `subetha report` send reports about SubEtha itself to the relay's own operator. A new
relay takes none. To take them, turn reports on for a topic of yours **on that relay** and set `PROBLEM_REPORTS` to
the line `subetha reports init` prints:

```json
{ "topic": "@you/subetha-reports", "key": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" }, "days": 30 }
```

Set `days` to the topic's `retention_days`, because people are told that number. Never point it at another relay's topic.

The deploy workflow reads it from a variable of the GitHub environment (not a secret: the key is public), checks it, and
stops before changing anything if it is wrong. Set it for `production` only, since each relay has topics of its own, then
deploy again. Delete the variable to turn reports off:

```bash
gh variable set PROBLEM_REPORTS --env production
```
