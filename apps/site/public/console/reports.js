// The Reports tab: problem reports people sent to one of your topics (REPORTS_PLAN.md). They are
// opened in this page, with a key that stays in this page's memory. What is in a report was written
// by a stranger, so all of it is shown as text (textContent), never as markup or as a link.
import { $, all, errorText, when } from "./dom.js";
import { client, state } from "./state.js";
import { onTab } from "./tabs.js";

/** Report keys given to this page: topic → { keys }. Never stored. @type {Map<string, { keys: JsonWebKey[] }>} */
const held = new Map();
/** @type {any[]} */
let topics = [];
/** @param {string} text */
const say = (text) => { $("repMsg").textContent = text; };
/** @returns {string} */
const topic = () => $("repTopic").value;
const reader = () => new SubEtha.ReportReader(client(), topic(), held.get(topic()) ?? { keys: [] });
/** @param {JsonWebKey} k */
const publicOf = ({ kty, crv, x, y }) => ({ kty, crv, x, y });

async function loadTopics() {
  ({ topics } = await client().topics());
  const before = topic(), taking = topics.filter((t) => t.policy?.reports);
  $("repTopic").replaceChildren(...taking.map((t) => new Option(t.name, t.name)));
  if (taking.some((t) => t.name === before)) $("repTopic").value = before;
  $("repNone").hidden = taking.length > 0;
  $("repRead").hidden = !taking.length;
  if (taking.length) await show();
}

/** @param {(string | Node)[]} cells */
function row(cells) {
  const tr = document.createElement("tr");
  for (const c of cells) { const td = document.createElement("td"); td.append(c); tr.append(td); }
  return tr;
}
/** @param {string} label @param {() => unknown} run */
function button(label, run) {
  const b = document.createElement("button");
  b.className = "secondary";
  b.textContent = label;
  b.onclick = () => Promise.resolve(run()).catch((e) => say(errorText(e)));
  return b;
}

async function show() {
  const has = held.has(topic());
  $("repKeyRow").hidden = has;
  $("repList").hidden = !has;
  $("repOne").hidden = true;
  if (!has) return say("Choose this topic's key file to open its reports. It stays in this page and is forgotten when you close it.");
  say("Opening reports…");
  const text = $("repText").value.trim(), app = $("repApp").value.trim(), version = $("repVersion").value.trim();
  const asked = topic();
  const found = await reader().list({ ...(text && { text }), ...(app && { app }), ...(version && { version }), ...($("repAll").checked ? {} : { handled: false }), limit: 100 });
  if (asked !== topic()) return;
  $("repRows").replaceChildren(...found.map((r) => row([r.id, when(r.time * 1000), r.problem ? `(${r.problem})` : `${r.app} ${r.version}`, r.error || r.note, r.handled ? "Handled" : "New", button("Open", () => openOne(r.id))])));
  say(found.length ? `${found.length} report${found.length === 1 ? "" : "s"}.` : "No reports match.");
}

/** @param {string} id */
async function openOne(id) {
  const r = await reader().open(id);
  $("repOne").hidden = false;
  $("repOneTitle").textContent = `${r.id} · ${when(r.time * 1000)} · deleted ${when(r.expires * 1000)}`;
  $("repOneText").textContent = r.report ? JSON.stringify(r.report, null, 2) : `This report can't be read: ${r.problem}.`;
  $("repOneActions").replaceChildren(
    button(r.handled ? "Mark not handled" : "Mark handled", async () => { await reader().handled(r.id, !r.handled); await show(); }),
    button("Delete", async () => { if (confirm(`Delete report ${r.id}? This can't be undone.`)) { await reader().remove(r.id); await show(); } }),
  );
}

$("repTopic").onchange = () => show().catch((e) => say(errorText(e)));
$("repFind").onclick = () => show().catch((e) => say(errorText(e)));
$("repKeyFile").onchange = async () => {
  $("repKeyMsg").textContent = "";
  try {
    const parsed = JSON.parse(await $("repKeyFile").files[0].text());
    if (!Array.isArray(parsed?.keys) || !parsed.keys.length || !parsed.keys.every((/** @type {any} */ k) => k?.d && k.x && k.y)) throw new Error();
    held.set(topic(), { keys: parsed.keys });
  } catch { return void ($("repKeyMsg").textContent = "That isn't a report key file."); }
  finally { $("repKeyFile").value = ""; }
  show().catch((e) => say(errorText(e)));
};

// Taking reports on a topic. The key is saved by the person before the relay is told of it: a key
// the relay uses and nobody has would seal reports that can never be opened.
/** @type {{ name: string; key: JsonWebKey } | null} */
let making = null;
$("repMake").onclick = async () => {
  const name = $("repNew").value.trim();
  if (!SubEtha.protocol.isTopic(name)) return void ($("repNewMsg").textContent = `A topic looks like @${state.me.handle}/reports.`);
  if (topics.some((t) => t.name === name && t.policy?.reports)) return void ($("repNewMsg").textContent = `${name} already takes reports.`);
  making = { name, key: (await SubEtha.protocol.generateSealingKey()).privateJwk };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ keys: [making.key] }, null, 2)], { type: "application/json" }));
  a.download = `subetha-reports-${name.replace(/[^a-z0-9-]+/gi, "_")}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  $("repSaved").hidden = false;
  $("repNewMsg").textContent = `Keep ${a.download} somewhere safe and private. Without it nobody can read the reports, SubEtha included.`;
};
$("repTurnOn").onclick = async () => {
  if (!making) return;
  const { name, key } = making;
  try {
    const now = (await client().topics()).topics.find((/** @type {any} */ t) => t.name === name)?.policy ?? {};
    if (now.reports) throw new Error(`${name} already takes reports`);
    await client().configureTopic(name, { ...now, reports: { keys: [publicOf(key)] } });
    held.set(name, { keys: [key] });
    making = null;
    $("repSaved").hidden = true;
    $("repNewMsg").textContent = `${name} takes reports. Put this in the app's configuration: ${JSON.stringify({ topic: name, key: publicOf(key), days: SubEtha.protocol.REPORT_DEFAULTS.retention_days })}`;
    await loadTopics();
  } catch (e) { $("repNewMsg").textContent = errorText(e); }
};
all("#repApp, #repVersion, #repText").forEach((i) => i.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => { if (e.key === "Enter") $("repFind").click(); }));

onTab("reports", () => loadTopics().catch((e) => say(errorText(e))));
