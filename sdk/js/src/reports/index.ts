// @subetha/sdk/reports: "Report a problem" for any app (REPORTS_PLAN.md). Needs no account, and
// makes no request until the person sends a report.
export { Reporter, ReportSendError } from "./reporter.ts";
export type { BuiltReport, Report, ReporterOptions, SentReport } from "./reporter.ts";
export { openReportDialog, offerReport, watchErrors, type DialogOptions } from "./dialog.ts";
export { startOwnReports, type OwnReports } from "./own-page.ts";
export { scrub, type ScrubRule } from "./scrub.ts";
