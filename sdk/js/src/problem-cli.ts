// `subetha report`: tells the people who run this relay about a problem with SubEtha.
import { SubEthaError } from "./client.ts";
import { useRelay } from "./reports/own.ts";
import type { Reporter } from "./reports/reporter.ts";

export interface ProblemIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Asks the person at the terminal; absent when nobody is there. */
  ask?: (question: string) => Promise<string>;
  /** Keeps this machine's name for the topic, so that its reports count as one sender's. */
  storage?: { getItem(name: string): string | null; setItem(name: string, value: string): void };
}

/** A fault in SubEtha, rather than a refusal or a mistyped command. */
export const isFault = (e: unknown): boolean =>
  e instanceof SubEthaError ? e.status >= 500 : e instanceof ReferenceError || e instanceof RangeError || (e instanceof TypeError && !(e as { cause?: unknown }).cause && e.message !== "fetch failed");

const yes = (s: string) => /^y(es)?$/i.test(s.trim());

export async function sendProblem(reporter: Reporter, relay: string, f: typeof fetch, io: ProblemIo, note: string): Promise<number> {
  const host = new URL(relay).host;
  if (!io.ask) throw new Error("subetha report shows you the report and asks before sending: run it in a terminal");
  const takes = await useRelay(reporter, relay, f);
  if (!takes) throw new Error(`${host} takes no problem reports`);
  if (io.storage) reporter.configure({ storage: io.storage });
  const built = reporter.build(note || (await io.ask("What went wrong? ")));
  io.out(built.text);
  io.err(`\nNothing has been sent yet. This is exactly what would be sent. Only the people who run ${host} can read it, and it is deleted after ${takes.days ?? 30} days.`);
  if (!yes(await io.ask("Send it? [y/N] "))) { io.err("Not sent."); return 1; }
  const sent = await reporter.send(built);
  io.out(`Sent. The report number is ${sent.id}; quote it if you ask about this, or to have it deleted.`);
  return 0;
}

/** After a fault: offers a report, and never turns the original failure into another one. */
export async function offerProblem(reporter: Reporter, relay: string, f: typeof fetch, io: ProblemIo): Promise<void> {
  if (!io.ask) return;
  try {
    if (yes(await io.ask("This looks like a fault in SubEtha. Report it? You'll see what is sent first. [y/N] "))) await sendProblem(reporter, relay, f, io, "");
  } catch (e) { io.err(`The report wasn't sent: ${(e as Error).message}`); }
}
