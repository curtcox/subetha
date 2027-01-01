// SubEtha Chat's root: sign-in and the shell that lays out the sidebar, the open screen or panel,
// and the thread pane. Each screen and panel is in its own file.
import { ConsoleSignIn } from "./console-signin.tsx";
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
  return (
    <div class="signin">
      <div class="card">
        <h1>{t("app.name")}</h1>
        <p class="muted">{t("signin.tagline")}</p>
        <ConsoleSignIn id="consoleSignin" then="Then you come back here." />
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
