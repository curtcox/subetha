// "Report a problem", from the first screen on: signing in is what most often fails. The recorder
// starts when this module loads, so console.js imports it first. Steps name what was done, never
// what was typed or whose it was (sdk/js/src/reports/own.ts).
import { startOwnReports } from "/sdk/reports.js";
import { $, all } from "./dom.js";

/** Which screen is open: the address may carry a sign-in's code. */
function page() {
  const tab = document.querySelector("#tabs button.active")?.getAttribute("data-tab");
  const section = ["signin", "choice", "existing", "create"].find((id) => !$(id).hidden);
  return `/console/${section ?? tab ?? ""}`;
}
const reports = startOwnReports("SubEtha console", "web", page);

/** Records a step and how it went. @param {string} what @param {Parameters<typeof reports.reporter.step>[1]} [detail] */
export const step = (what, detail) => reports.reporter.step(what, detail);
/** Records a failure the page handled and showed. @param {string} what @param {unknown} e */
export const problem = (what, e) => { step(what); reports.reporter.error(e); };

reports.ready.then((on) => { $("reportBtn").hidden = !on; });
$("reportBtn").onclick = () => reports.open();
all("#tabs button").forEach((b) => b.addEventListener("click", () => step("opened a tab", { tab: b.dataset.tab })));
for (const [id, what] of /** @type {[string, string][]} */ ([["dbaSignin", "sign in with devicebasedauth.org"], ["signinOther", "sign in with another device"], ["existingOther", "use the account of another device"], ["tokenBtn", "sign in with a token"], ["choiceNew", "create a new account"], ["choiceExisting", "already has an account"], ["existingRetry", "sign in another way"], ["createBtn", "choose a handle"], ["createExisting", "already has an account (no handle)"], ["signout", "sign out"], ["dbaLink", "link devicebasedauth.org"], ["pushBtn", "turn on notifications"]])) {
  $(id)?.addEventListener("click", () => step(`pressed: ${what}`));
}
