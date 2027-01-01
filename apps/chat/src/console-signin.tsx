// Signing in through the console, as the sign-in and join pages offer it.
import { onRelay } from "./relay.ts";
import { t } from "./strings.ts";
import * as S from "./store.ts";

/**
 * The console's sign-in button with a `note` on what happens next. An app on an origin of its own
 * can't use that sign-in yet, so there it says where to get a token.
 */
export function ConsoleSignIn({ id, note }: { id: string; note: string }) {
  if (!onRelay) return <p class="muted small" id={id}>Make an API token in the <a href={S.CONSOLE_URL} target="_blank" rel="noopener">console</a>, under Tokens (scopes <code>publish</code> and <code>subscribe</code>), and paste it here.</p>;
  return (
    <>
      <button type="button" id={id} onClick={S.signInWithConsole}>{t("signin.consoleButton")}</button>
      <p class="muted small">{note}</p>
    </>
  );
}

/** What to call the token box: the second choice after the console, or the only one. */
export const tokenLabel = () => t(onRelay ? "signin.tokenLabel" : "signin.tokenOnly");
