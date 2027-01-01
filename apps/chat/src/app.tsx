// SubEtha Chat's root: sign-in and the shell that lays out the sidebar, the open screen or panel,
// and the thread pane. Each screen and panel is in its own file.
import { useEffect, useRef, useState } from "preact/hooks";
import { ConsoleSignIn, tokenLabel } from "./console-signin.tsx";
import { InvitePanel, JoinPage } from "./invite.tsx";
import { ChannelMembersPanel } from "./members.tsx";
import { ChannelSettingsPanel } from "./privacy.tsx";
import { NotificationsPanel } from "./notifications-panel.tsx";
import { t } from "./strings.ts";
import * as S from "./store.ts";
import { Home, NoRoom } from "./home.tsx";
import { IntegrationsPanel } from "./integrations-panel.tsx";
import { PolicyPanel } from "./policy-panel.tsx";
import { LaterPanel, RemindersPanel } from "./reminders-panel.tsx";
import { FilesPanel, RoomPane } from "./room.tsx";
import { onRelay } from "./relay.ts";
import { ReportButton } from "./report.tsx";
import { SearchPanel } from "./search-panel.tsx";
import { Sidebar } from "./sidebar.tsx";
import { ThreadPane } from "./thread.tsx";

export function App() {
  if (S.booting.value) return <div class="center muted">{t("app.loading")}</div>;
  return (
    <>
      {S.route.value.view === "join" ? <JoinPage /> : S.me.value ? <Shell /> : <SignIn />}
      {/* Always there, so screen readers announce what appears in it. */}
      <div class="toast-region" role="status" aria-live="polite">
        {S.toast.value && <div class={`toast${S.toast.value.error ? " error" : ""}`}>{S.toast.value.text}</div>}
      </div>
    </>
  );
}

// ---------- sign-in ----------

function SignIn() {
  const [tkn, setTkn] = useState("");
  const clerkHost = useRef<HTMLDivElement>(null);
  const clerk = S.clerkInstance.value;
  useEffect(() => {
    const el = clerkHost.current;
    if (!clerk || clerk.session || !el) return;
    clerk.mountSignIn(el, { routing: "hash", forceRedirectUrl: "/chat/", signUpForceRedirectUrl: "/chat/" });
    return () => { clerk.unmountSignIn?.(el); };
  }, [clerk]);
  return (
    <div class="signin">
      <div class="card">
        <h1>{t("app.name")}</h1>
        <p class="muted">{t("signin.tagline")}</p>
        {S.clerkRestricted.value && <p class="muted small">Sign-ups are invite-only; existing accounts can sign in below.</p>}
        {clerk && !clerk.session && <div id="clerk-signin" ref={clerkHost} />}
        {S.clerkError.value && <p class="muted small" role="status">{S.clerkError.value}</p>}
        <ConsoleSignIn id="consoleSignin" note="Signs in with devicebasedauth.org or an API token there, then comes back here." />
        <form onSubmit={(e) => { e.preventDefault(); void S.signIn(tkn); }}>
          <label for="token">{tokenLabel()}</label>
          <div class="row">
            <input id="token" value={tkn} onInput={(e) => setTkn(e.currentTarget.value)} placeholder="se_…" autocomplete="off" />
            <button id="tokenSignin" type="submit">{t("signin.submit")}</button>
          </div>
        </form>
        {onRelay && <p class="muted small">Signed in to the console with Google or GitHub? Create a token under Tokens there (scopes <code>publish</code> and <code>subscribe</code>) and paste it here.</p>}
        <ReportButton />
      </div>
    </div>
  );
}

// ---------- shell ----------

function Shell() {
  const r = S.route.value;
  const ws = S.workspace.value;
  const showThread = !!S.thread.value;
  return (
    <div class={`shell${showThread ? " with-thread" : ""}`}>
      <a class="skip-link" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>{t("app.skipToConversation")}</a>
      <Sidebar />
      <main class="main" id="main" tabIndex={-1}>
        {r.view === "home" && S.panel.value === "search" ? <SearchPanel /> : r.view === "home" || !ws ? <Home /> : S.panel.value === "reminders" ? <RemindersPanel /> : S.panel.value === "later" ? <LaterPanel /> : S.panel.value === "files" ? <FilesPanel /> : S.panel.value === "notifications" ? <NotificationsPanel /> : S.panel.value === "policy" ? <PolicyPanel /> : S.panel.value === "integrations" ? <IntegrationsPanel /> : S.panel.value === "search" ? <SearchPanel /> : S.panel.value === "invite" ? <InvitePanel /> : S.panel.value === "members" ? <ChannelMembersPanel /> : S.panel.value === "settings" ? <ChannelSettingsPanel /> : S.room.value ? <RoomPane /> : <NoRoom />}
      </main>
      {showThread && <ThreadPane />}
    </div>
  );
}
