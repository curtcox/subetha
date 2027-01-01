// Problem reports in SubEtha's own pages: the console and chat.
import { offerReport, openReportDialog, watchErrors } from "./dialog.ts";
import { ownReporter, useRelay, watchFetch } from "./own.ts";
import type { Reporter } from "./reporter.ts";

export interface OwnReports { reporter: Reporter; /** Whether this relay takes reports. */ ready: Promise<boolean>; open(): void }

/**
 * Starts recording in one of SubEtha's pages, before anyone signs in. It offers a report when the
 * page breaks, the relay fails, or a sign-in is refused; other refusals are ordinary answers.
 * `relay` is the relay's origin, for a page it doesn't serve.
 */
export function startOwnReports(app: string, version: string, page: () => string, relay: string = location.origin): OwnReports {
  const reporter = ownReporter(app, version, page), plain = globalThis.fetch.bind(globalThis);
  const dialog = { readers: `the people who run ${new URL(relay).host}`, days: 30 };
  // What fails first, such as finishing a sign-in, can fail before the relay has said where reports go.
  const offer = () => void ready.then((on) => { if (on) offerReport(reporter, dialog); });
  globalThis.fetch = watchFetch(reporter, relay, plain, (path, status) => {
    if (status >= 500 || path.startsWith("/v1/dba/signin/")) offer();
  });
  watchErrors(reporter, { offer });
  const ready = useRelay(reporter, relay, plain).then((r) => { if (r?.days) dialog.days = r.days; return !!r; }, () => false);
  return { reporter, ready, open: () => void openReportDialog(reporter, dialog) };
}
