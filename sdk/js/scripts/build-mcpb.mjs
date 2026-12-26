// Builds dist/subetha-chat-bridge.mcpb (MCP_PLAN.md phase 7): the local (stdio) SubEtha chat bridge
// as a desktop extension (MCPB manifest 0.3), so Claude Desktop installs it without hand-edited JSON.
// It runs the bundled CLI (dist/cli.js, from scripts/build.mjs) as `subetha chat bridge stdio`, with
// the state file `subetha chat bridge init --stdio` wrote (asked for at install; the CLI's default
// otherwise). Run after `npm run build`: node scripts/build-mcpb.mjs. Needs `zip` on PATH.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "..", "..");
const cli = join(root, "dist", "cli.js");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { CHAT_BRIDGE_TOOLS, CHAT_BRIDGE_PROMPTS } = await import(join(root, "src", "chat", "bridge.ts"));

export function bridgeManifest(v = version) {
  return {
    manifest_version: "0.3",
    name: "subetha-chat-bridge",
    display_name: "SubEtha chat bridge",
    version: v,
    description: "Act as your SubEtha Chat member, end-to-end encrypted rooms included, from your own device.",
    long_description: "A SubEtha chat bridge paired as a device of your SubEtha Chat member. It decrypts and encrypts on this computer, so your AI client can read and post in encrypted rooms while the relay sees only ciphertext. Set it up first with `subetha chat bridge init --workspace WS --handle H --stdio` and approve the pairing; then choose the state file it wrote here.",
    author: { name: "SubEtha", url: "https://subetha.us" },
    repository: { type: "git", url: "https://github.com/curtcox/subetha.git" },
    homepage: "https://subetha.us/docs/chat-bridge.html",
    documentation: "https://subetha.us/docs/chat-bridge.html",
    support: "https://github.com/curtcox/subetha/issues",
    icon: "icon.png",
    license: "MIT",
    server: {
      type: "node",
      entry_point: "server/cli.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/cli.js", "chat", "bridge", "stdio"],
        env: { SUBETHA_BRIDGE_STATE: "${user_config.state_file}" },
      },
    },
    tools: CHAT_BRIDGE_TOOLS.map((/** @type {{ name: string, title: string }} */ t) => ({ name: t.name, description: t.title })),
    // The bridge serves its prompts (catch_up, triage_mentions) itself; a manifest prompt is a client-side text template.
    prompts_generated: CHAT_BRIDGE_PROMPTS.length > 0,
    compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: ">=22.0.0" } },
    user_config: {
      state_file: {
        type: "file",
        title: "Bridge state file",
        description: "The file `subetha chat bridge init --stdio` wrote (it holds the bridge's device key: keep it private).",
        required: true,
        default: "${HOME}/.config/subetha/chat-bridge.json",
      },
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!existsSync(cli)) throw new Error("dist/cli.js is missing: run npm run build first");
  const stage = join(root, "dist", "mcpb");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "server"), { recursive: true });
  copyFileSync(cli, join(stage, "server", "cli.js"));
  copyFileSync(join(repo, "apps", "site", "public", "static", "chat-icon-192.png"), join(stage, "icon.png"));
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(bridgeManifest(), null, 2) + "\n");
  const out = join(root, "dist", "subetha-chat-bridge.mcpb");
  rmSync(out, { force: true });
  execFileSync("zip", ["-qr", out, "."], { cwd: stage });
  console.log(`wrote ${out}`);
}
