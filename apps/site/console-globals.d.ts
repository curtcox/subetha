// What the console's modules find on window: the SDK from /sdk.js (sdk/js/src/web.ts), and Clerk,
// which clerk.js loads. For type checking only (tsconfig.console.json).
import type { ReportReader } from "../../sdk/js/src/reports/reader.ts";
import type { SubEtha as Client, protocol as Protocol, browserPushProblem as BrowserPushProblem, enterBrowserAccount as EnterBrowserAccount, leaveBrowserAccount as LeaveBrowserAccount, turnOnBrowserPush as TurnOnBrowserPush } from "@subetha/sdk";

/** Checks the names and arguments of SDK calls. The answers are the relay's JSON, left untyped.
 *  startDbaLink is overloaded, and inference would keep only its last form. */
type Untyped<T> = { [K in keyof T]: K extends "startDbaLink" ? T[K] : T[K] extends (...args: infer A) => Promise<unknown> ? (...args: A) => Promise<any> : T[K] extends (...args: infer A) => unknown ? (...args: A) => any : T[K] };

declare global {
  type ConsoleClient = Untyped<Client>;
  const SubEtha: {
    new (options: ConstructorParameters<typeof Client>[0]): ConsoleClient;
    protocol: typeof Protocol;
    ReportReader: typeof ReportReader;
    browserPushProblem: typeof BrowserPushProblem;
    turnOnBrowserPush: typeof TurnOnBrowserPush;
    enterBrowserAccount: typeof EnterBrowserAccount;
    leaveBrowserAccount: typeof LeaveBrowserAccount;
  };
  interface Window { Clerk?: any; __internal_ClerkUICtor?: any; SubEthaEdge?: any }
  interface Navigator { standalone?: boolean }
}
