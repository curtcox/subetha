# SubEtha Pricing, Loss-Budget & Reserve Review Log (DRAFT)

_Monthly review log required by PRINCIPLES.md §4.3.5 (`^loss-budget`). Each review reconciles metered usage (`GET /v1/operator/metering`) against Cloudflare and Twilio invoices (`pnpm --filter @subetha/pricing reconcile`), publishes the period in [`docs/books.md`](books.md) (`pnpm --filter @subetha/pricing books`), verifies circuit breakers and billing alerts ([`infra/cloudflare-alerts.md`](../infra/cloudflare-alerts.md)), and records any pricing or limit changes._

| Review date | Period | Reviewer | Operating net | Loss budget used | Reserve coverage | Actions / decisions |
|---|---|---|---:|---|---|---|
| _(pending first live review)_ | — | — | — | — | — | Confirm targets in `pricing/reserve.yaml`, configure Cloudflare alerts per `infra/cloudflare-alerts.md`, and run first monthly books close. |
