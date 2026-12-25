// The Account tab: moving topics, or a handle, to another account of yours (ACCOUNT_MOVE_PLAN.md). One account
// offers them, the other accepts, and each signs in again to do it. That sign-in may leave the page,
// so what it is for waits in this tab's session storage.
import { signInAgainWithClerk } from "./clerk.js";
import { $, all, errorText, session, usd, when } from "./dom.js";
import { esc } from "./html.js";
import { problem } from "./report.js";
import { state } from "./state.js";
import { onTab, showTab } from "./tabs.js";

const PENDING = "subetha.pendingMove";
const say = (t) => { $("moveMsg").textContent = t; };
const label = (who) => (who.handle ? `@${who.handle}` : who.id);
const RESULTS = { moves: "Moves", copied: "Is copied", stops: "Stops" };
const KINDS = { handle: "handle", workspace: "", link: "", name: "global name", endpoint: "endpoint", source: "webhook source", slack: "Slack channel", transform: "transform", forward: "forward", dead_letter: "dead letters" };

/** "the handle @old and 3 topics". */
const sizeOf = ({ handle, money, topics, topic_count: n = topics.length }) =>
  [...(handle ? [`the handle @${handle}`] : []), ...(money ? ["the money"] : []), ...(n || !(handle || money) ? [`${n} topic${n === 1 ? "" : "s"}`] : [])].join(" and ");

// ---------- what would change ----------
/** Shows a plan, with a button that does it. */
function showPlan(plan, { title, action, run }) {
  $("movePlan").hidden = false;
  $("movePlanTitle").textContent = title;
  $("movePlanTopics").textContent = [...(plan.handle ? [`the handle @${plan.handle}`] : []), ...(plan.money ? ["the money"] : []), ...plan.topics].join(", ");
  $("movePlanRows").innerHTML = plan.changes.map((c) => `<tr><td><b>${esc(RESULTS[c.result])}</b></td><td>${esc(KINDS[c.kind])} ${esc(c.what)}</td><td><code>${esc(c.topic)}</code></td><td>${esc(c.why)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">Nothing else is attached to them.</td></tr>`;
  $("movePlanNotes").innerHTML = [
    plan.keep_access ? "The account they leave can go on publishing to them and reading them." : "The account they leave can no longer use them: its devices, tokens and scripts stop working with them.",
    `The account that ${plan.paid_by === plan.from.id ? "gives" : "gets"} them pays ${usd(plan.price_usd_micros)}.`,
    ...(plan.notes ?? []), ...(plan.changed ? ["Something changed since this was offered. Offer it again from the other account."] : []),
    ...plan.blocked.map((why) => `It can't be done now: ${why}.`),
  ].map((t) => `<li>${esc(t)}</li>`).join("");
  $("movePlanGo").textContent = action;
  $("movePlanGo").disabled = plan.blocked.length > 0 || !!plan.changed;
  $("movePlanGo").onclick = run;
}
$("movePlanClose").onclick = () => { $("movePlan").hidden = true; };

const chosen = () => ($("moveAll").checked ? "all" : all("[data-move-topic]").filter((b) => b.checked).map((b) => b.dataset.moveTopic));
$("moveAll").onchange = async () => {
  $("moveTopics").hidden = $("moveAll").checked;
  if ($("moveAll").checked) return;
  try {
    const [{ topics }, { names }] = await Promise.all([state.client.topics(), state.client.names()]);
    const list = [...new Set([...topics.filter((t) => !t.policy.chat).map((t) => t.name), ...names.map((n) => n.name)])];
    $("moveTopics").innerHTML = list.map((t) => `<label class="check"><input type="checkbox" data-move-topic="${esc(t)}"> <code>${esc(t)}</code></label>`).join("<br>") || "You have no topics.";
  } catch (e) { say(errorText(e)); }
};
$("moveForm").onsubmit = async (ev) => {
  ev.preventDefault();
  say("");
  const body = { to: $("moveTo").value.trim(), topics: chosen(), keep_access: $("moveKeep").checked, ...($("moveHandle").value ? { handle: $("moveHandle").value } : {}), ...(state.me.dba_account && $("moveMoney").checked ? { money: true } : {}) };
  try {
    const plan = await state.client.request("POST", "/v1/account/moves?dry_run=1", body);
    showPlan(plan, {
      title: `Moving ${sizeOf(plan)} to ${label(plan.to)}`, action: `Sign in again and offer to ${label(plan.to)}`,
      run: () => confirmFirst({ path: "/v1/account/moves", body: { ...body, topics: plan.topics }, plan_hash: plan.plan_hash }),
    });
  } catch (e) { say(errorText(e)); }
};

// ---------- signing in again ----------
/** Has the person sign in to this account again, then makes the call. */
async function confirmFirst(call) {
  $("movePlanGo").disabled = true;
  session(PENDING, JSON.stringify({ ...call, account: state.me.id }));
  try {
    if (state.me.dba_account) {
      location.assign((await state.client.request("POST", "/v1/account/confirm", { purpose: call.plan_hash })).url);
      return;
    }
    if (!(await confirmWithClerk(call.plan_hash))) await signInAgainWithClerk("audit");
  } catch (e) {
    session(PENDING, null);
    say(errorText(e));
    $("movePlanGo").disabled = false;
  }
}

/** With the Google or GitHub sign-in this browser has: false when it is missing or too old. */
async function confirmWithClerk(purpose) {
  const token = await state.clerk?.session?.getToken({ skipCache: true });
  if (!token) return false;
  let r;
  try { r = await state.client.request("POST", "/v1/account/confirm", { purpose, clerk_session_token: token }); }
  catch (e) { if (e.body?.code === "confirmation_required") return false; throw e; }
  await carryOn(r);
  return true;
}

/** Makes the call the person signed in again for. */
async function carryOn({ purpose, confirmation }) {
  const call = JSON.parse(session(PENDING) ?? "null");
  session(PENDING, null);
  if (!call || call.account !== state.me.id || (purpose && purpose !== call.plan_hash)) { say("That sign-in was for something else. Nothing was moved."); return; }
  const move = await state.client.request("POST", call.path, { ...call.body, plan_hash: call.plan_hash, confirmation });
  $("movePlan").hidden = true;
  say(move.direction === "out" ? `Offered. Sign in as ${label(move.to)}, here or on another device, and accept it under Account within an hour.` : "");
  await loadMoves();
}

/** Whether this tab is waiting for the person to sign in again. */
export const moveWaits = () => session(PENDING) !== null;

/** Back in the console after signing in again. `hash` has the answer when it was at devicebasedauth.org. */
export async function resumeMove(hash) {
  const call = JSON.parse(session(PENDING) ?? "null");
  if (!hash && (!call || call.account !== state.me.id)) return;
  showTab("audit");
  try {
    if (hash) {
      if (!call) { say("That sign-in didn't start in this tab. Nothing was moved."); return; }
      const answer = hash.get("error") ? { error: hash.get("error") } : { code: hash.get("code") };
      await carryOn(await state.client.request("POST", "/v1/account/confirm/finish", { state: hash.get("state"), ...answer }));
    } else if (!(await confirmWithClerk(call.plan_hash))) throw new Error("this browser hasn't signed in to this account again. Nothing was moved; start again");
  } catch (e) {
    session(PENDING, null);
    say(errorText(e));
    problem("could not confirm a move", e);
  }
}

// ---------- offers and moves ----------
const STATES = {
  offered: (m) => (m.direction === "in" ? `offered to you by ${label(m.from)}` : `offered to ${label(m.to)}, until ${when(m.expires_at)}`),
  running: (m) => `moving: ${m.topics_left} left`,
  done: (m) => `${m.direction === "in" ? `moved here from ${label(m.from)}` : `moved to ${label(m.to)}`} on ${when(m.done_at)}`,
};
let timer = 0;
async function loadMoves() {
  clearTimeout(timer);
  const { moves } = await state.client.request("GET", "/v1/account/moves");
  $("moveRows").innerHTML = moves.map((m) => `<li>${esc(sizeOf(m))} ${esc(STATES[m.state]?.(m) ?? m.state)} ${m.state === "offered" ? `${m.direction === "in" ? `<button data-move-review="${esc(m.id)}">Review</button> ` : ""}<button class="secondary" data-move-cancel="${esc(m.id)}">${m.direction === "in" ? "Refuse" : "Cancel"}</button>` : ""}</li>`).join("");
  // Reading a move that is under way does the next few topics.
  const running = moves.find((m) => m.state === "running");
  if (!running) return;
  await state.client.request("GET", `/v1/account/moves/${running.id}`).catch(() => {});
  timer = setTimeout(() => loadMoves().catch((e) => say(errorText(e))), 1000);
}
$("moveRows").onclick = async (ev) => {
  const { moveReview, moveCancel } = ev.target.dataset;
  try {
    if (moveCancel) { await state.client.request("DELETE", `/v1/account/moves/${moveCancel}`); $("movePlan").hidden = true; await loadMoves(); }
    if (!moveReview) return;
    const plan = await state.client.request("GET", `/v1/account/moves/${moveReview}`);
    showPlan(plan, {
      title: `${label(plan.from)} offers you ${sizeOf(plan)}`, action: "Sign in again and accept",
      run: () => confirmFirst({ path: `/v1/account/moves/${plan.id}/accept`, body: {}, plan_hash: plan.plan_hash }),
    });
  } catch (e) { say(errorText(e)); }
};
onTab("audit", () => {
  const { handle, other_handles: others = [] } = state.me, held = [...(handle ? [handle] : []), ...others];
  $("moveHandleRow").hidden = !held.length;
  $("moveMoneyRow").hidden = !state.me.dba_account;
  $("moveHandle").innerHTML = `<option value="">Stays here</option>${held.map((h) => `<option value="${esc(h)}">@${esc(h)} moves too</option>`).join("")}`;
  loadMoves().catch((e) => say(errorText(e)));
});
