// "Report a problem" in SubEtha Chat, signed in or not. It records which screens were opened and how
// requests ended, never a message, a room or a name (sdk/js/src/reports/own.ts).
import { signal } from "@preact/signals";
import { startOwnReports, type OwnReports } from "@subetha/sdk/reports";
import { relayOrigin } from "./relay.ts";
import { t } from "./strings.ts";

const on = signal(false);
let reports: OwnReports | null = null;

/** Called before anything else, so that a failing start is recorded too. `view` names the screen. */
export function startReports(view: () => string): void {
  reports = startOwnReports("SubEtha Chat", "web", () => `/chat/${view()}`, relayOrigin);
  void reports.ready.then((r) => { on.value = r; });
}
export const step = (what: string, detail?: Record<string, string | number | boolean>) => reports?.reporter.step(what, detail);

export function ReportButton() {
  return on.value ? <button type="button" class="link small report-problem" onClick={() => reports?.open()}>{t("app.reportProblem")}</button> : null;
}
