import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  isCallExpression,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
  isTemplateExpression,
} from "typescript/ast";
import { API } from "typescript/sync";

const root = "workers/api/src";
// Every D1 table in workers/api/migrations has one module that holds its queries.
/** @type {Record<string, string>} */
const owners = {
  handles: "accounts.ts",
  handle_claims: "handle-claims.ts",
  account_confirmations: "account-confirm.ts",
  account_move_items: "account-move-queries.ts",
  account_moves: "account-move-queries.ts",
  account_signins: "account-signins.ts",
  accounts: "accounts.ts",
  audit_log: "accounts.ts",
  chat_bridges: "chat/bridges.ts",
  chat_links: "chat/links.ts",
  chat_members: "chat-directory-queries.ts",
  chat_operator_audit: "chat/workspace-routes.ts",
  chat_operator_policy: "chat/policy.ts",
  chat_workspaces: "chat-directory-queries.ts",
  command_credentials: "chat/command-grants.ts",
  dba_link_states: "dba-link-terminal.ts",
  dba_links: "dba-links.ts",
  dba_signin_choices: "dba-signin.ts",
  dba_signin_states: "dba-signin.ts",
  devices: "device-queries.ts",
  endpoint_credentials: "as-me.ts",
  endpoints: "endpoint-queries.ts",
  files: "file-queries.ts",
  guarded_voice_credentials: "guarded-voice-creds.ts",
  guarded_voice_events: "guarded-voice-sessions.ts",
  guarded_voice_sessions: "guarded-voice-sessions.ts",
  guarded_voice_webhooks: "guarded-voice-sessions.ts",
  idempotency_keys: "idempotency.ts",
  ingest_sources: "ingest.ts",
  ledger_journal: "ledger-queries.ts",
  mcp_task_cancels: "mcp-tasks.ts",
  personal_feeds: "chat/personal-feeds.ts",
  push_credentials: "push-credentials.ts",
  site_event_consent: "site-event-producer.ts",
  slack_bindings: "slack-routes.ts",
  slack_teams: "slack-routes.ts",
  stripe_payments: "payments.ts",
  subscriptions: "endpoint-queries.ts",
  tokens: "token-queries.ts",
  topic_keys: "keys.ts",
  topic_name_sales: "names.ts",
  topic_names: "names.ts",
  topic_transforms: "transform-queries.ts",
  topics: "topic-queries.ts",
  verify_sends: "endpoint-model.ts",
};
const queryTables = new RegExp(`\\b(?:FROM|JOIN|UPDATE(?:\\s+OR\\s+\\w+)?|INTO)\\s+(?:main\\.)?["\`\\[]?(${Object.keys(owners).join("|")})\\b`, "gi");
/** @type {string[]} */
const errors = [];

const migrations = "workers/api/migrations";
/** @type {Set<string>} */
const created = new Set();
for (const name of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
  const sql = readFileSync(join(migrations, name), "utf8");
  for (const [, table = ""] of sql.matchAll(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?(\w+)/gi)) created.add(table.toLowerCase());
  for (const [, table = ""] of sql.matchAll(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`\[]?(\w+)/gi)) created.delete(table.toLowerCase());
}
for (const table of created) if (!owners[table]) errors.push(`${migrations}: table ${table} has no owning module in scripts/check-d1-owners.mjs`);
for (const [table, owner] of Object.entries(owners)) {
  if (!created.has(table)) errors.push(`scripts/check-d1-owners.mjs: ${table} is not a table in ${migrations}`);
  if (!existsSync(join(root, owner))) errors.push(`scripts/check-d1-owners.mjs: ${table}'s owner ${owner} does not exist`);
}

const api = new API();
try {
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".d.ts")) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(root, file);
    if (path.startsWith("vendor/")) continue;
    const handle = api.createSourceFile(file, readFileSync(file, "utf8"));
    try {
      const source = handle.sourceFile;
      /** @param {import("typescript/ast").Node} node */
      const visit = (node) => {
        if (isCallExpression(node) && isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
          const arg = node.arguments?.[0];
          if (arg && !isStringLiteral(arg) && !isNoSubstitutionTemplateLiteral(arg) && !isTemplateExpression(arg)) {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            errors.push(`${file}:${line}: pass prepare() its SQL as a literal so its tables can be checked`);
          }
          const sql = arg?.getText(source) ?? "";
          const tables = new Set([...sql.matchAll(queryTables)].flatMap(([, table]) => table?.toLowerCase() ?? []));
          // A join touching both tables belongs with either table owner so it can stay atomic.
          if (tables.size && ![...tables].some((table) => path === owners[table])) {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            const modules = [...tables].map((table) => owners[table]).join(" or ");
            errors.push(`${file}:${line}: move the query to ${modules}`);
          }
        }
        node.forEachChild(visit);
      };
      visit(source);
    } finally {
      handle.dispose();
    }
  }
} finally {
  api.close();
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
