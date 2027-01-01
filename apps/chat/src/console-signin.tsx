// Signing in through the console, as the sign-in and join pages offer it.
import { t } from "./strings.ts";
import * as S from "./store.ts";

/** The console's sign-in button, with what happens next: `then` says where people come back to. */
export function ConsoleSignIn({ id, then }: { id: string; then: string }) {
  return (
    <>
      <button type="button" id={id} onClick={S.signInWithConsole}>{t("signin.consoleButton")}</button>
      <p class="muted small">{t("signin.consoleNote")} {then}</p>
    </>
  );
}
